import { DurableObject } from "cloudflare:workers";
import { createOAuthGateway } from "./oauth-gateway.js";
import { createWorker } from "./worker.js";
import { StagingApprovalLedger } from "./staging-approval-ledger.js";
import { createHardwareWriteOptions, createHardwareVerificationOptions, stagingOrigin } from "./staging-links.js";

const readWorker = createWorker(createHardwareVerificationOptions());
const writeWorker = createWorker(createHardwareWriteOptions());

export default createOAuthGateway({
  origin: stagingOrigin,
  backend: canWrite => canWrite ? writeWorker : readWorker,
  writeScope: true
});

export class StagingWriteApprovals extends DurableObject {
  fetch(request) {
    return new StagingApprovalLedger(this.ctx).fetch(request);
  }
}
