import { and, eq, inArray } from 'drizzle-orm';

import type { RecordPerson } from '@polygonlabs/primer-api-types';

import type { EventAuthor } from './events.ts';
import type { DatabaseInternals } from './internal.ts';

import { uniqueViolation } from './errors.ts';
import { transactionWithRecords } from './records.ts';
import { documentCollaborators, users } from './schema.ts';

export type CollaboratorRole = (typeof documentCollaborators.$inferSelect)['role'];

/** A collaborator row with the person's display name. */
export interface CollaboratorListing {
  userId: string;
  role: CollaboratorRole;
  grantedBy: string;
  createdAt: Date;
  displayName: string;
}

export interface CollaboratorsModule {
  /** The user's collaborator role on the document; null when they have none. */
  loadCollaboratorRole(params: { documentId: string; userId: string }): Promise<CollaboratorRole | null>;
  /** The user's role on each of the documents they collaborate on. */
  loadCollaboratorRoles(params: { documentIds: string[]; userId: string }): Promise<Map<string, CollaboratorRole>>;
  /** The document's collaborators, oldest grant first. */
  list(params: { documentId: string }): Promise<CollaboratorListing[]>;
  /** One collaborator of the document; null when the user is not one. */
  find(params: { documentId: string; userId: string }): Promise<CollaboratorListing | null>;
  /** Adds the collaborator and records it, naming `person`;
   *  'collaborator_exists' when the user already is one. */
  add(params: {
    id: string;
    documentId: string;
    userId: string;
    role: CollaboratorRole;
    grantedBy: string;
    createdAt: Date;
    person: { id: string; email: string; displayName: string };
    author: EventAuthor;
  }): Promise<'ok' | 'collaborator_exists'>;
  /** Sets the collaborator's role under the row lock, recording the change
   *  only when the role differs; 'not_found' when the user is not one. */
  changeRole(params: {
    documentId: string;
    userId: string;
    role: CollaboratorRole;
    author: EventAuthor;
  }): Promise<'ok' | 'not_found'>;
  /** Removes the collaborator and records it; nothing when the user is not one. */
  remove(params: { documentId: string; userId: string; author: EventAuthor }): Promise<void>;
}

/** A person as a record names them. */
function recordPerson(u: { id: string; email: string; displayName: string }): RecordPerson {
  return { id: u.id, email: u.email, name: u.displayName };
}

const listingColumns = {
  userId: documentCollaborators.userId,
  role: documentCollaborators.role,
  grantedBy: documentCollaborators.grantedBy,
  createdAt: documentCollaborators.createdAt,
  displayName: users.displayName,
};

export function createCollaboratorsModule(internals: DatabaseInternals): CollaboratorsModule {
  const { db } = internals;
  return {
    async loadCollaboratorRole({ documentId, userId }) {
      const [row] = await db
        .select({ role: documentCollaborators.role })
        .from(documentCollaborators)
        .where(
          and(
            eq(documentCollaborators.documentId, documentId),
            eq(documentCollaborators.userId, userId),
          ),
        )
        .limit(1);
      return row?.role ?? null;
    },

    async loadCollaboratorRoles({ documentIds, userId }) {
      const out = new Map<string, CollaboratorRole>();
      if (documentIds.length === 0) return out;
      const rows = await db
        .select({
          documentId: documentCollaborators.documentId,
          role: documentCollaborators.role,
        })
        .from(documentCollaborators)
        .where(
          and(
            eq(documentCollaborators.userId, userId),
            inArray(documentCollaborators.documentId, documentIds),
          ),
        );
      for (const r of rows) out.set(r.documentId, r.role);
      return out;
    },

    async list({ documentId }) {
      return db
        .select(listingColumns)
        .from(documentCollaborators)
        .innerJoin(users, eq(users.id, documentCollaborators.userId))
        .where(eq(documentCollaborators.documentId, documentId))
        .orderBy(documentCollaborators.createdAt);
    },

    async find({ documentId, userId }) {
      const [row] = await db
        .select(listingColumns)
        .from(documentCollaborators)
        .innerJoin(users, eq(users.id, documentCollaborators.userId))
        .where(and(eq(documentCollaborators.documentId, documentId), eq(documentCollaborators.userId, userId)));
      return row ?? null;
    },

    async add({ id, documentId, userId, role, grantedBy, createdAt, person, author }) {
      try {
        await transactionWithRecords(internals, {
          author,
          fn: async (tx, record) => {
            await tx.insert(documentCollaborators).values({
              id,
              documentId,
              userId,
              role,
              grantedBy,
              createdAt,
            });
            record({ documentId, type: 'collaborator-added', payload: { person: recordPerson(person), role } });
          },
        });
      } catch (err) {
        if (uniqueViolation(err)) return 'collaborator_exists';
        throw err;
      }
      return 'ok';
    },

    async changeRole({ documentId, userId, role, author }) {
      return transactionWithRecords(internals, {
        author,
        fn: async (tx, record) => {
          // The role before, read under the row lock, so the record says what changed.
          const [existing] = await tx
            .select({ role: documentCollaborators.role, email: users.email, displayName: users.displayName })
            .from(documentCollaborators)
            .innerJoin(users, eq(users.id, documentCollaborators.userId))
            .where(and(eq(documentCollaborators.documentId, documentId), eq(documentCollaborators.userId, userId)))
            .for('update', { of: documentCollaborators });
          if (!existing) return 'not_found' as const;
          await tx
            .update(documentCollaborators)
            .set({ role })
            .where(and(eq(documentCollaborators.documentId, documentId), eq(documentCollaborators.userId, userId)));
          if (existing.role !== role) {
            record({
              documentId,
              type: 'collaborator-role-changed',
              payload: { person: recordPerson({ id: userId, ...existing }), from: existing.role, to: role },
            });
          }
          return 'ok' as const;
        },
      });
    },

    async remove({ documentId, userId, author }) {
      await transactionWithRecords(internals, {
        author,
        fn: async (tx, record) => {
          const removed = await tx
            .delete(documentCollaborators)
            .where(and(eq(documentCollaborators.documentId, documentId), eq(documentCollaborators.userId, userId)))
            .returning({ role: documentCollaborators.role });
          if (removed.length > 0) {
            const [person] = await tx
              .select({ id: users.id, email: users.email, displayName: users.displayName })
              .from(users)
              .where(eq(users.id, userId));
            record({
              documentId,
              type: 'collaborator-removed',
              payload: { person: recordPerson(person), role: removed[0].role },
            });
          }
        },
      });
    },
  };
}
