// kagan/threads and kagan/chat both export `send`, so this module gives the stand-in's thread one that name.
export { get, project, projects, sendThread as send } from "./kagan-stub.mjs";
