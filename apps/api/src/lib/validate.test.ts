import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import type { Refusal } from './validate.ts';

import { validate, validateJsonBody } from './validate.ts';

const Body = z.object({ name: z.string().min(1) });
// Malformed has a status other than 400 on purpose: a helper that answered a
// fixed 400 would otherwise pass.
const malformed: Refusal = { status: 415, body: { error: 'invalid_body', message: 'JSON parse failed' } };
const invalid: Refusal = { status: 422, body: { error: 'invalid_name' } };

function jsonApp(refusal: Refusal | ((error: z.ZodError) => Refusal) = invalid): Hono {
  const app = new Hono();
  app.post('/', async (c) => {
    const parsed = await validateJsonBody(c, { schema: Body, malformed, invalid: refusal });
    if (!parsed.ok) return parsed.response;
    return c.json({ name: parsed.data.name }, 200);
  });
  return app;
}

function post(app: Hono, body: string | Blob, contentType?: string): Promise<Response> {
  return Promise.resolve(
    app.request('/', {
      method: 'POST',
      body,
      headers: contentType ? { 'Content-Type': contentType } : {}
    })
  );
}

describe('validateJsonBody', () => {
  it('hands a valid body to the handler', async () => {
    const res = await post(jsonApp(), JSON.stringify({ name: 'a' }), 'application/json');
    expect(res.status).equal(200);
    expect(await res.json()).deep.equal({ name: 'a' });
  });

  it("answers a body that is not JSON with the site's malformed refusal", async () => {
    const res = await post(jsonApp(), '{not json', 'application/json');
    expect(res.status).equal(415);
    expect(await res.json()).deep.equal({ error: 'invalid_body', message: 'JSON parse failed' });
  });

  it("answers a body the schema refuses with the site's refusal", async () => {
    const res = await post(jsonApp(), JSON.stringify({ name: '' }), 'application/json');
    expect(res.status).equal(422);
    expect(await res.json()).deep.equal({ error: 'invalid_name' });
  });

  it('lets a site choose its refusal from the Zod error', async () => {
    // Each answer is a literal; the error only selects which one. The bytes a
    // client sees never depend on Zod's wording.
    const byField = (error: z.ZodError): Refusal =>
      error.issues[0]?.path[0] === 'name'
        ? { status: 400, body: { error: 'invalid_body', message: 'name must be a non-empty string' } }
        : { status: 400, body: { error: 'invalid_body' } };
    const res = await post(jsonApp(byField), JSON.stringify({ name: 7 }), 'application/json');
    expect(res.status).equal(400);
    expect(await res.json()).deep.equal({ error: 'invalid_body', message: 'name must be a non-empty string' });
  });

  it('answers a schema with an async refinement with the site refusal, not a 500', async () => {
    const Async = z.object({ name: z.string() }).refine(async (v) => v.name !== 'taken');
    const app = new Hono();
    app.post('/', async (c) => {
      const parsed = await validateJsonBody(c, { schema: Async, malformed, invalid });
      if (!parsed.ok) return parsed.response;
      return c.json({ name: parsed.data.name }, 200);
    });
    const res = await post(app, JSON.stringify({ name: 'taken' }), 'application/json');
    expect(res.status).equal(422);
    expect(await res.json()).deep.equal({ error: 'invalid_name' });
  });

  it('lets a route refuse with its own body type, as the OAuth routes do', async () => {
    // The literal register.ts sends today; it must typecheck as a Refusal
    // without a cast (the type-level proof is this file compiling).
    type OAuthBody = { error: string; error_description: string };
    const oauthMalformed: Refusal<OAuthBody> = {
      status: 400,
      body: { error: 'invalid_client_metadata', error_description: 'body must be JSON' }
    };
    const oauthInvalid: Refusal<OAuthBody> = {
      status: 400,
      body: { error: 'invalid_client_metadata', error_description: 'client_name and redirect_uris required' }
    };
    const app = new Hono();
    app.post('/', async (c) => {
      const parsed = await validateJsonBody(c, { schema: Body, malformed: oauthMalformed, invalid: oauthInvalid });
      if (!parsed.ok) return parsed.response;
      return c.json({ name: parsed.data.name }, 200);
    });
    const bad = await post(app, '{not json', 'application/json');
    expect(bad.status).equal(400);
    expect(await bad.json()).deep.equal({ error: 'invalid_client_metadata', error_description: 'body must be JSON' });
    const refused = await post(app, JSON.stringify({ name: '' }), 'application/json');
    expect(await refused.json()).deep.equal({
      error: 'invalid_client_metadata',
      error_description: 'client_name and redirect_uris required'
    });
  });

  // Handlers read the body with c.req.json(), which ignores Content-Type, so
  // a client that omits the header is served today. Hono's json validator
  // would see such a body as {}.
  it('reads a JSON body sent without a JSON Content-Type', async () => {
    const res = await post(jsonApp(), JSON.stringify({ name: 'a' }), 'text/plain');
    expect(res.status).equal(200);
    expect(await res.json()).deep.equal({ name: 'a' });
  });

  // A string body makes Request add text/plain, so only a Blob body sends
  // no Content-Type at all, as a client posting a Blob or buffer does.
  it('reads a JSON body sent with no Content-Type header at all', async () => {
    const bytes = new Blob([JSON.stringify({ name: 'a' })]);
    expect(new Request('http://x/', { method: 'POST', body: bytes }).headers.get('content-type')).equal(null);
    const res = await post(jsonApp(), bytes);
    expect(res.status).equal(200);
    expect(await res.json()).deep.equal({ name: 'a' });
  });
});

describe('validate', () => {
  it('validates a value the handler has already read', async () => {
    const app = new Hono();
    app.get('/', async (c) => {
      const parsed = await validate(c, {
        schema: z.coerce.number().int().positive(),
        value: c.req.query('limit'),
        refusal: invalid
      });
      if (!parsed.ok) return parsed.response;
      return c.json({ limit: parsed.data }, 200);
    });
    const good = await app.request('/?limit=5');
    expect(await good.json()).deep.equal({ limit: 5 });
    const bad = await app.request('/?limit=x');
    expect(bad.status).equal(422);
    expect(await bad.json()).deep.equal({ error: 'invalid_name' });
  });
});
