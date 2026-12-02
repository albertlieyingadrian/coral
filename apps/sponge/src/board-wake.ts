// A post or a click can wake the already-running local Router. The ordinary peer loop handles
// an absent socket or an interrupted request. No Board data or addresses are included.
import { connect } from "node:net";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

let pending: Promise<void> | undefined;
let last = 0;
export function nudgeBoard(database: string) {
  const defaultStore = join(process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share"), "oh", "sponge", "sponge.sqlite");
  // Isolated stores (tests, demonstrations and separate profiles) only wake an explicitly associated socket.
  if (!process.env.OH_BOARD_WAKE_SOCKET && resolve(database) !== resolve(defaultStore)) return;
  if (pending || Date.now() - last < 1500) return;
  last = Date.now();
  const address =
    process.env.OH_BOARD_WAKE_SOCKET ??
    process.env.OH_CONTROL_SOCKET ??
    join(process.env.OH_STATE_DIR ?? join(homedir(), ".local", "state", "oh", "ohd"), "ohd.sock");
  pending = new Promise<void>((done) => {
    const socket = connect(address);
    let acknowledged = false;
    // A busy Mac can schedule its connect callback more than 100 ms later. Queue the complete
    // line now and keep the socket open for the daemon's acknowledgment before a short-lived CLI exits.
    const timeout = setTimeout(() => socket.destroy(), 1000);
    socket.once("data", () => {
      acknowledged = true;
      socket.destroy();
    });
    socket.once("error", () => socket.destroy());
    socket.once("close", () => {
      clearTimeout(timeout);
      if (!acknowledged) last = 0;
      done();
    });
    socket.write('{"method":"board.sync_now"}\n');
  }).finally(() => {
    pending = undefined;
  });
}
export const flushBoardWake = () => pending;
