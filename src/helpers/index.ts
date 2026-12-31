/**
 * The `@filestor/sdk/helpers` entry (docs/design/transfer-helpers.md
 * sections 3–8; docs/design/mcp-execution.md decision D7): public exports
 * only. The pure, runtime-agnostic transfer and pagination helpers, built
 * only on `client.call` with literal catalog operation IDs, the bounded
 * Board work context (docs/design/board-agent-workflow.md section 3), the
 * Board image upload (docs/design/board-image-upload.md section 3.1), and the
 * schema-driven public projection and outcome view shared by the CLI and
 * MCP adapters, which make no call. No `node:` module, filesystem,
 * environment or network access of their own; filesystem helpers belong to
 * `@filestor/sdk/node`.
 */
import { FilestorHelperError, FilestorHttpError } from '../client/index.js';
import { boardWorkContext, boardWorkContextLimits } from './board.js';
import { uploadBoardImage } from './image.js';
import { bulkDelete, summarizeBulkDelete } from './bulk.js';
import { downloadFile, readBounded } from './download.js';
import { directoryEntries, directoryPages } from './iterate.js';
import { outcomeView, projectResult } from './projection.js';
import { uploadBlob } from './upload.js';

/** Get private guidance for a genuine server challenge. Never log the result. */
export const agentContextFor = FilestorHttpError.agentContextFor;

export {
  boardWorkContext, boardWorkContextLimits, bulkDelete, directoryEntries, directoryPages, downloadFile, FilestorHelperError, outcomeView, projectResult, readBounded, summarizeBulkDelete, uploadBlob,
  uploadBoardImage,
};
export type { HelperErrorCode } from '../client/index.js';
export type {
  BoardWorkContext, BoardWorkContextInput, BoardWorkContextOmittedPointer, BoardWorkContextOperationId, BoardWorkContextOptions, UntrustedText,
} from './board.js';
export type { UploadBoardImageInput } from './image.js';
export type { BulkDeleteInput, BulkDeleteResponse, BulkDeleteSummary } from './bulk.js';
export type { DownloadInput, DownloadOptions } from './download.js';
export type { DirectoryOptions, DirectoryPageItem, DirectoryQuery, FileEntry } from './iterate.js';
export type { ClientFor } from './options.js';
export type { OmittedPointer, OutcomeView, ProjectionOperation, PublicProjection } from './projection.js';
export type { UploadBlobInput } from './upload.js';
