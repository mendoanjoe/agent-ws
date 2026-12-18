import { type Adapter, httpVerify, manifest } from "../adapter.ts";

const API = "https://api.instabox.sh/v1";

export const instabox: Adapter = {
  manifest: manifest({
    id: "instabox",
    name: "InstaBox",
    runner: "managed",
    paid: true,
    cost_model: "metered",
    setup: [
      "Create an API key in the InstaBox dashboard (API Keys).",
      "sv set INSTABOX_KEY_<ACCOUNT> -e production, then sv push cf -e production.",
      "Set the account's secret_ref to that name and press Verify.",
    ],
    docs_url: "https://instabox.sh",
    unverified: [`GET ${API}/templates with a Bearer header (InstaBox may expect another header name)`, "command execution is not implemented yet"],
  }),
  verify: (a) => httpVerify(a, `${API}/templates`),
};
