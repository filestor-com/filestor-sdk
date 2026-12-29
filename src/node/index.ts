/**
 * The `@filestor/sdk/node` entry (docs/design/transfer-helpers.md sections
 * 3.1, 7.2 and 8.2; docs/design/board-image-upload.md section 3.2): public
 * exports only. The Node file helpers are the only
 * package entry with filesystem access. They take absolute paths only and
 * read no process state, environment or working directory, and they reach
 * the server only through the pure helpers over `client.call`.
 */
import { FilestorHelperError } from '../client/index.js';
import { uploadBoardImageFile } from './board-image-file.js';
import { downloadToFile, reserveDestination } from './destination.js';
import { uploadFile } from './upload-file.js';

export { downloadToFile, FilestorHelperError, reserveDestination, uploadBoardImageFile, uploadFile };
export type { HelperErrorCode, LocalCode, LocalPathReason } from '../client/index.js';
export type { ClientFor } from '../helpers/options.js';
export type { UploadBoardImageFileInput } from './board-image-file.js';
export type {
  CommitOptions, CommitResult, DownloadToFileOptions, DownloadToFileResult, FileResult, Reservation, ReserveOptions,
} from './destination.js';
export type { UploadFileInput } from './upload-file.js';
