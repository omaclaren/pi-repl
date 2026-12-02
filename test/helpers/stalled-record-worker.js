// A record writer's thread that takes every write and never finishes one, as one would that waits on the
// record's lock: for the Lean helper's test of a record that falls behind.
import { parentPort } from "node:worker_threads";

parentPort.on("message", () => {});
