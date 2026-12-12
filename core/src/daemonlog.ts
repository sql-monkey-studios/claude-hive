// One line of the daemon's log, written once. Under the boot entry the daemon's stdout already is daemon.log (launchd's
// StandardOutPath, systemd's StandardOutput=append, and the daemon a release upgrade respawns), so a line written to the
// file and to stdout showed twice there. The file is the record; stdout gets the line only when a person is watching it
// (a terminal), or when the file could not be written and stdout is all there is.

export interface LogSinks {
  /** appends to daemon.log; throws when it cannot */
  append: (text: string) => void;
  write: (text: string) => void;
  isTTY: boolean;
}

export function writeLogLine(text: string, s: LogSinks): void {
  let saved = false;
  try {
    s.append(text);
    saved = true;
  } catch {
    // the file is not writable: stdout is the only place left for the line
  }
  if (!saved || s.isTTY) s.write(text);
}
