import addons from "./addons.ts";
import app from "./app.ts";
import common from "./common.ts";
import files from "./files.ts";
import session from "./session.ts";
import settings from "./settings.ts";
import sidebar from "./sidebar.ts";

export default { name: "简体中文", messages: { ...common, ...settings, ...app, ...sidebar, ...files, ...session, ...addons } };
