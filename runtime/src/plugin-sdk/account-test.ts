// Public plugin-SDK surface for a provider's own account test: the contract
// a plugin's `testAccount` answers with, and the reader every test uses for
// its one HTTP answer, so a refused key reads the same on every provider's
// row. The contract and the runner live in
// `src/agents/providers/account-test/`. Import it as
// `player-one/plugin-sdk/account-test`.

export type {
  AccountTestConnection,
  AccountTestContext,
  AccountTestFailure,
  AccountTestOutcome,
  ProviderAccountTest,
} from "../agents/providers/account-test/contract.js";
export {
  accountTestFailureForStatus,
  countWords,
  listLength,
  providerErrorWords,
  readAccountTestResponse,
} from "../agents/providers/account-test/http.js";
