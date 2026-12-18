// Zod schemas for the wire contract. Each schema's type is inferred from it,
// so the runtime check and the static type cannot drift apart. Re-exports are
// explicit so the package's public surface is visible in one place.
export { ApiErrorBody } from './errors.js';
export { FolderNameRequest, SetDocumentFolderRequest } from './folders.js';
export { UploadForm } from './upload.js';
export { AddVersionForm, DocumentPatchRequest, VersionNote, VersionPatchRequest } from './documents.js';
export {
  AddExternalRecipientRequest,
  PublishExternalShareRequest,
  RequestExternalCodeRequest,
  VerifyExternalCodeRequest
} from './externalShare.js';
