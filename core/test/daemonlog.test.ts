import { describe, expect, it } from "vitest";
import { writeLogLine } from "../src/daemonlog.js";

const sinks = (isTTY: boolean, appendFails = false) => {
  const file: string[] = [];
  const stdout: string[] = [];
  return {
    file,
    stdout,
    s: {
      append: (t: string) => {
        if (appendFails) throw new Error("EACCES");
        file.push(t);
      },
      write: (t: string) => void stdout.push(t),
      isTTY,
    },
  };
};

describe("daemon log lines", () => {
  it("under the boot entry (stdout is daemon.log, not a terminal) a line is written once, to the file", () => {
    const x = sinks(false);
    writeLogLine("a\n", x.s);
    // stdout is the same file there: writing it too is what showed every line twice
    expect(x.file).toEqual(["a\n"]);
    expect(x.stdout).toEqual([]);
  });

  it("in a terminal the line goes to the file and to the screen", () => {
    const x = sinks(true);
    writeLogLine("a\n", x.s);
    expect(x.file).toEqual(["a\n"]);
    expect(x.stdout).toEqual(["a\n"]);
  });

  it("when the file cannot be written, stdout still gets the line", () => {
    const x = sinks(false, true);
    writeLogLine("a\n", x.s);
    expect(x.file).toEqual([]);
    expect(x.stdout).toEqual(["a\n"]);
  });
});
