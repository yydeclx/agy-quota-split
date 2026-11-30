// A sample is acknowledged only after the entire archive/report operation succeeds.
export function createArchiveGuard(readMtime, archive) {
  let committedMtime = 0;
  return {
    run(operation = archive) {
      const mtime = readMtime();
      const result = operation();
      committedMtime = mtime;
      return result;
    },
    check() {
      const mtime = readMtime();
      if (mtime <= 0 || mtime === committedMtime) return false;
      archive();
      committedMtime = mtime;
      return true;
    }
  };
}
