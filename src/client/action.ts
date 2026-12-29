/** Private one-shot controller. Transport supplies schema-backed ports. */
import { FilestorActionError, FilestorHttpError, FilestorProtocolError } from './errors.js';
import type { ActionProofRecord, ClientResult } from './response.js';
import type { ActionObservation, ActionOperationId, CallOptions } from './types.js';

export interface ActionPorts {
  request(options: unknown, receive: (proof: ActionProofRecord) => void): Promise<ClientResult>;
  status(reference: string, options: unknown): Promise<ClientResult>;
  cancel(reference: string, options: unknown): Promise<ClientResult>;
  redeem(reference: string, options: unknown): Promise<ClientResult>;
}
const terminal = ['redeemed', 'denied', 'canceled', 'expired', 'invalid'];

function observation(proof: ActionProofRecord, frontendOrigin: string): ActionObservation {
  const operationId = proof.operationId as ActionOperationId, state = proof.state, expiresAt = proof.expiresAt;
  const reference = proof.id, url = frontendOrigin + proof.approvalPath;
  return Object.freeze({ operationId, state, expiresAt, reference: () => reference, approvalUrl: () => url,
    toJSON: () => ({ operationId, state, expiresAt }) });
}

/** No persistence, polling, browser work or direct credential access. */
export function actionHandle(operationId: ActionOperationId, frontendOrigin: string, ports: ActionPorts) {
  let busy = false, requested = false, disabled = false, approved = false;
  let retained: ActionProofRecord | undefined;
  const refuse = (): never => { throw new FilestorActionError('ACTION_STATE', operationId); };
  const mismatch = (): never => { throw new FilestorProtocolError('UNEXPECTED_REPRESENTATION', operationId, true, 200); };
  const reference = (): string => retained === undefined ? refuse() : retained.id;
  async function exclusive<T>(run: () => Promise<T>): Promise<T> {
    if (busy) return refuse();
    busy = true;
    try { return await run(); } finally { busy = false; }
  }
  return Object.freeze({
    request: (options?: CallOptions) => exclusive(async () => {
      if (requested) return refuse();
      requested = true;
      let continuation: ActionProofRecord | undefined;
      try {
        const result = await ports.request(options, proof => { continuation = proof; });
        disabled = true;
        return Object.freeze({ kind: 'performed' as const, result });
      } catch (error) {
        if (!(error instanceof FilestorHttpError) || error.status !== 403 || continuation === undefined
          || continuation.operationId !== operationId || terminal.includes(continuation.state)) throw error;
        retained = continuation;
        return Object.freeze({ kind: 'approval-required' as const, handoff: observation(continuation, frontendOrigin) });
      }
    }),
    status: (options?: CallOptions) => exclusive(async () => {
      const id = reference();
      approved = false;
      const result = await ports.status(id, options);
      if (result.kind !== 'data') return mismatch();
      // Transport already validates the closed status schema. Bind this
      // observation to this handle rather than trusting another valid proof.
      const proof = result.data as ActionProofRecord;
      if (proof.id !== id || proof.operationId !== operationId || proof.approvalPath !== `/account/approvals/${id}`) return mismatch();
      if (terminal.includes(proof.state)) disabled = true;
      approved = !disabled && proof.state === 'approved';
      return observation(proof, frontendOrigin);
    }),
    cancel: (options?: CallOptions) => exclusive(async () => {
      const id = reference();
      disabled = true; approved = false;
      return ports.cancel(id, options);
    }),
    redeem: (options?: CallOptions) => exclusive(async () => {
      const id = reference();
      if (disabled || !approved) return refuse();
      disabled = true; approved = false;
      return ports.redeem(id, options);
    }),
  });
}
