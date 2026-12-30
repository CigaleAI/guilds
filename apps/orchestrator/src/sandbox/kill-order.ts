/**
 * Which process in an instance's container the kernel ends when memory runs out. It ends the one
 * with the highest score among those under the full limit: the memory a process holds, plus its
 * `oom_score_adj` in thousandths of the limit. A process starts with the `oom_score_adj` of the one
 * that starts it, and may raise it. The command daemon keeps 0, since without it the container
 * looks up and cannot be reached.
 */

/**
 * The score of every command and of what it starts. It is the least Chrome sets on a page's
 * helpers, whatever Chrome was started with, so none of them is behind a command that holds less.
 */
const COMMAND_SCORE = 200;

/**
 * The score of the container's main command, which ends the container with it: after every command,
 * and before the daemon, so a container with nothing else to end stops, and is replaced.
 */
const MAIN_COMMAND_SCORE = 150;

/** The shell command, with its own score raised before it does anything. */
function withScore(score: number, command: string): string {
  return `echo ${score} > /proc/self/oom_score_adj; ${command}`;
}

/** The command, which the kernel ends, with whatever it starts, before the container's main command and its daemon. */
export function endedBeforeDaemon(command: string): string {
  return withScore(COMMAND_SCORE, command);
}

/** The main command of an instance's container: it does nothing, for as long as the container is up. */
export const MAIN_COMMAND = ["sh", "-c", withScore(MAIN_COMMAND_SCORE, "exec tail -f /dev/null")];
