import { type Adapter, httpVerify, manifest } from "../adapter.ts";

const API = "https://boat.dev/api/v1";

export const boat: Adapter = {
  manifest: manifest({
    id: "boat",
    name: "Boat",
    runner: "managed",
    paid: true,
    cost_model: "metered",
    setup: [
      "Create an account-wide API key in Boat (machine-scoped keys cannot list sandboxes).",
      "sv set BOAT_KEY_<ACCOUNT> -e production, then sv push cf -e production.",
      "Set the account's secret_ref to that name and press Verify.",
    ],
    docs_url: "https://docs.boat.dev",
    unverified: [`GET ${API}/sandboxes (credential check)`, "command execution is not implemented yet"],
  }),
  verify: (a) => httpVerify(a, `${API}/sandboxes`),
};
