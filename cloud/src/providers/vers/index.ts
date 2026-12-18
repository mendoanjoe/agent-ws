import { type Adapter, httpVerify, manifest } from "../adapter.ts";

const API = "https://api.vers.sh/api/v1";

export const vers: Adapter = {
  manifest: manifest({
    id: "vers",
    name: "Vers",
    runner: "managed",
    paid: true,
    cost_model: "metered",
    setup: [
      "Create an API key in the Vers dashboard.",
      "sv set VERS_KEY_<ACCOUNT> -e production, then sv push cf -e production.",
      "Set the account's secret_ref to that name and press Verify.",
    ],
    docs_url: "https://docs.vers.sh/api-reference/introduction",
    unverified: [`GET ${API}/vms (credential check)`, "command execution is not implemented yet"],
  }),
  verify: (a) => httpVerify(a, `${API}/vms`),
};
