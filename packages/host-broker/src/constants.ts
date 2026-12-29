/* oxlint-disable no-magic-numbers -- every number the broker is built from, in one place */
/**
 * Every number the broker is built from, in one place.
 *
 * The lint rule against bare literals is right for behaviour and wrong for definitions: a number
 * gets here only after it has a name and a reason.
 */

/** The byte that ends a protocol line: `\n`, as a number. */
export const NEWLINE_BYTE = 10

/** Bytes in a kibibyte. */
export const BYTES_PER_KIB = 1024

/** One protocol line may not exceed this many bytes. */
export const MAX_LINE_BYTES = 16 * BYTES_PER_KIB

/** One answer may not exceed this many bytes. */
export const MAX_OUTPUT_BYTES = 64 * BYTES_PER_KIB

/** Structured preview data stays well below the client's 1 MiB response ceiling. */
export const PREVIEW_DATA_MAX_BYTES = 256 * BYTES_PER_KIB

/** The default rate-limit window, one minute. */
export const DEFAULT_WINDOW_MS = 60_000

/** How much of the end of a log one tail reads. */
export const TAIL_WINDOW_BYTES = 256 * BYTES_PER_KIB

/** The longest `log.tail` pattern, in characters. */
export const MAX_PATTERN_CHARS = 200

/** A failure message carries at most this many characters of the program output. */
export const MAX_ERROR_CHARS = 500

/** Arguments are capped to this many characters in the audit log. */
export const MAX_AUDIT_ARGS_CHARS = 200

/** How long the liveness probe of an existing socket waits before calling it stale. */
export const LIVENESS_TIMEOUT_MS = 200

/** How much longer than an operation's own deadline the wrapper waits. */
export const TIMEOUT_SLACK_MS = 1000

/** The largest delay Node's timers accept (2^31 - 1 ms). */
export const MAX_TIMER_MS = 2_147_483_647

/** The deployment container's name, unless the host says otherwise. */
export const DEFAULT_CONTAINER = 'dsh'

/** The docker client, unless the host says otherwise. */
export const DEFAULT_DOCKER = 'docker'

/** The git client, unless the host says otherwise. */
export const DEFAULT_GIT = 'git'

/** The fallback when none of the usual locations has `ip`. */
export const DEFAULT_IP = 'ip'

/** Where `ip` usually lives; the broker takes the first that exists. */
export const IP_CANDIDATES = ['/usr/bin/ip', '/usr/sbin/ip', '/sbin/ip', '/bin/ip'] as const

/** The systemctl client `service.status` runs, unless the host says otherwise. */
export const DEFAULT_SYSTEMCTL = 'systemctl'

/** Where `systemctl` usually lives; the broker takes the first that exists. */
export const SYSTEMCTL_CANDIDATES = [
  '/usr/bin/systemctl',
  '/bin/systemctl',
  '/usr/sbin/systemctl',
] as const

/** The pnpm client `broker.update` runs, unless the host says otherwise. */
export const DEFAULT_PNPM = 'pnpm'

/** The npm client the published-package update runs. */
export const DEFAULT_NPM = 'npm'

/** The fallback when none of the usual locations has `ss`. */
export const DEFAULT_SS = 'ss'

/** Where `ss` usually lives; the broker takes the first that exists. */
export const SS_CANDIDATES = ['/usr/bin/ss', '/usr/sbin/ss', '/sbin/ss', '/bin/ss'] as const

/** Characters of the socket hash that name a build root: enough to keep two sockets apart. */
export const BUILD_KEY_CHARS = 16

/** How long a shutdown waits for requests that are already being answered. */
export const DRAIN_TIMEOUT_MS = 5000

/** A stalled answer write must not hold the deployment lock either; the answer is lost. */
export const SEND_TIMEOUT_MS = 5000

/** A compose that never returns must not hold the deployment lock forever. */
export const COMPOSE_TIMEOUT_MS = 15 * 60_000

/**
 * A build may take minutes; the per-program default is ten seconds. Fifteen was measured too tight
 * for a cold `:dev`: when the base stage is rebuilt the apt layer misses, and `dpkg` unpacking the
 * browser libraries alone runs 12-15 minutes on a four-core box, so the operation was killed mid
 * `apt-get install` and the deployment never got as far as a recreate.
 */
/** The shortest a caller may bound a build to: below this it is not a build, it is a mistake. */
export const BUILD_MIN_MS = 60_000

export const BUILD_TIMEOUT_MS = 30 * 60_000

/**
 * The most a caller may hold a build open for, and the broker's own request bound for the deploy
 * operations: a cold `:dev` on slow hardware needs more than the default, and the caller knows its
 * own hardware. The request bound has to reach this ceiling, or the per-call argument cannot raise
 * anything.
 */
export const BUILD_CEILING_MS = 60 * 60_000

/**
 * What the operations' request bound adds to the ceiling. A build stopped at its deadline still has
 * to stop its container and reap images before it can answer; the wrapper's own bound must leave
 * room for that, or the caller gets a generic timeout instead of the bound-specific report.
 */
export const BUILD_MARGIN_MS = 60_000

/** How long a deferred action waits after its answer is written, so the client can read it. */
export const AFTER_RESPONSE_DELAY_MS = 500

/** How long a recreate has to show a healthy container before it is rolled back. */
export const RECREATE_WAIT_MS = 180_000

/** How often that question is asked while waiting. */
export const RECREATE_POLL_MS = 2_000

/**
 * How long `gcb.update`'s host half waits for the restarted host broker to stage its commit.
 *
 * The restart re-stages the export and installs its dependencies, which is a network step; the wait
 * exists so the answer says "staged", not "asked", and a timeout is a visible failure rather than a
 * broker that silently keeps serving the previous commit.
 */
export const GCB_HOST_WAIT_MS = 300_000

/** 16 minutes: GitHub's 15-minute device-flow window plus a margin. */
export const AUTHORIZE_TIMEOUT_MS = 960_000

/** Room for the answer to be written after the device-flow timer fires. */
export const AUTHORIZE_MARGIN_MS = 10_000

/** The longest GitHub OAuth code or state the broker will carry in an operation. */
export const MAX_GITHUB_CODE_CHARS = 4096
export const MAX_GITHUB_STATE_CHARS = 512

/** The longest GitHub login callback URL accepted with `webAuth.begin`. */
export const MAX_GITHUB_REDIRECT_URI_CHARS = 4096

/** The callback path GitHub redirects to after a login, after any public mount prefix. */
export const GITHUB_CALLBACK_PATH = '/auth/github/callback'

/** The only hosts allowed to use plain http for a GitHub login callback. */
export const GITHUB_LOOPBACK_HOSTNAMES: ReadonlySet<string> = new Set([
  'localhost',
  '127.0.0.1',
  '[::1]',
])

/** How often that wait looks at the pid file and the staged export. */
export const GCB_HOST_POLL_MS = 2_000

/**
 * How long `gcb.update`'s one network step may run.
 *
 * The broker may have no ssh agent and no proxy, where git does not fail — it waits on a prompt
 * that never comes. A pull either finishes inside this bound or the operation says so.
 */
export const GCB_PULL_TIMEOUT_MS = 60_000

/** The default per-operation deadline. */
export const DEFAULT_EXEC_TIMEOUT_MS = 10_000

/** Four sequential docker reads get more room than one; a slow daemon is not a hang. */
export const VERSIONS_TIMEOUT_MS = 30_000

/** UTF-8 continuation byte: the top two bits are `10`. */
export const UTF8_CONTINUATION_MASK = 0b1100_0000
export const UTF8_CONTINUATION_PREFIX = 0b1000_0000

/** The longest UTF-8 sequence, so a cut inside one backs off by at most this much. */
export const MAX_UTF8_SEQUENCE = 4

/** One operation may buffer this much program output before failing. */
export const MAX_EXEC_BUFFER_BYTES = 1024 * BYTES_PER_KIB

/** How many requests may be queued on one connection before reading pauses. */
export const INTAKE_QUEUE_LIMIT = 16

/** Directory permission bits that let someone else replace what is inside. */
export const FORBIDDEN_DIRECTORY_BITS = 0o022

/** Sticky parents such as `/tmp` keep other users from replacing the socket directory. */
export const STICKY_DIRECTORY_BIT = 0o1000

/** Files the broker writes — the audit log — are readable by their owner only. */
export const FILE_MODE = 0o600

/** The socket is readable by its owner only. */
export const SOCKET_MODE = 0o600

/** The socket's directory is openable by its owner only. */
export const DIRECTORY_MODE = 0o700
