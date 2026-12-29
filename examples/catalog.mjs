// Read the bundled metadata. No credentials or running server are required.
import { operationCatalog } from '@filestor/sdk/contract';

for (const [id, operation] of Object.entries(operationCatalog)) {
  if (id.startsWith('files.')) console.log(id, operation.method, operation.path);
}
