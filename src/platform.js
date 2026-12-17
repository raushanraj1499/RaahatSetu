import { unfinished } from "./contracts.js";

// Owner 4. The demo fixture is test data and is never the live data source.
export const platform = {
  async authenticate(pass) {
    throw unfinished("Operator authentication");
  },
  async readPublicDrive() {
    throw unfinished("DynamoDB drive reads");
  },
  async readWork(actor) {
    throw unfinished("Role-scoped workspace reads");
  },
  async commitAction(command, transition) {
    // Supply a fresh drive draft to transition(draft, command) on every attempt.
    // Save the resulting draft and the operation receipt in one transaction.
    throw unfinished("Transactional action processing");
  },
};
