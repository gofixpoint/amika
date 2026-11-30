import { parseGcpCredentials } from "./internal/credentials";

/**
 * Where a GCP account key's rigs run: the key's project, and its zone (the
 * key's `zone` field, else the default). Throws when the key is not a
 * usable service account key, with a message that names what is wrong but
 * never repeats the key. For a caller that checks a key before storing it,
 * or a replacement key against the one it replaces.
 */
export function gcpKeyPlacement(apiKey: string): {
  projectId: string;
  zone: string;
} {
  const { projectId, zone } = parseGcpCredentials({ apiKey });
  return { projectId, zone };
}
