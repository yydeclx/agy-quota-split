// A sample is acknowledged only after the entire archive/report operation succeeds.
export function createArchiveGuard(readStamp, archive) {
  let committedStamp = 0;
  return {
    run(operation = archive) {
      const stamp = readStamp();
      const result = operation();
      committedStamp = stamp;
      return result;
    },
    check() {
      const stamp = readStamp();
      if (!stamp || stamp === committedStamp) return false;
      archive();
      committedStamp = stamp;
      return true;
    }
  };
}
