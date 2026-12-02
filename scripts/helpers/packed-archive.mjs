/**
 * Read the archive file name from `npm pack --json` output.
 *
 * npm 11 prints an array of packed packages; npm 12 prints an object keyed by package name.
 * Scripts run through `npm run` pick up whichever npm the lockfile hoists, so accept both.
 */
const packedArchive = (output) => {
  const result = JSON.parse(output);
  const entries = Array.isArray(result) ? result : Object.values(result ?? {});

  if (
    entries.length !== 1 ||
    typeof entries[0]?.filename !== 'string' ||
    entries[0].filename === ''
  ) {
    throw new Error(`Expected one packed archive from npm pack --json, got: ${output}`);
  }

  return entries[0].filename;
};

export default packedArchive;
