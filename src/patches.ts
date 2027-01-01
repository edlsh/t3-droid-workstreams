// The git patch T3 draws as a diff, from what Droid says about the files it changed.
import type { DiffChange } from '@agentclientprotocol/sdk/experimental/v2';
import type { EditedFile } from './tool-cards.ts';

export interface FileEdit extends EditedFile {
  operation: 'add' | 'modify' | 'delete' | 'move';
  /** The changed parts, from the first `@@` on. Empty when there are none, or Droid did not say. */
  hunks: string;
}

const MAX_PATCH = 64 * 1024;
/** T3 ends a patch it cuts with this line, and then says the diff is incomplete. */
const CUT = '\n… output truncated for transport';

/** The one hunk that writes a whole new file. */
export function newFile(content: string): string {
  if (content === '') return '';
  const complete = content.endsWith('\n');
  const lines = (complete ? content.slice(0, -1) : content).split('\n');
  return `@@ -0,0 +1,${lines.length} @@\n${lines.map((line) => `+${line}\n`).join('')}${complete ? '' : '\\ No newline at end of file\n'}`;
}

export const changesOf = (edits: readonly FileEdit[]): DiffChange[] =>
  // T3 counts these as files.
  edits
    .filter(({ operation, path }, index) => edits.findIndex((edit) => edit.operation === operation && edit.path === path) === index)
    .map(({ operation, path, oldPath }): DiffChange => {
      if (operation === 'move') return { operation, path, oldPath: oldPath ?? path };
      return { operation, path } as DiffChange;
    });

/** All edits as one patch, or undefined when there is nothing to draw. */
export function gitPatch(edits: readonly FileEdit[]): string | undefined {
  // T3 takes the header of a lone file without a hunk for the text of that file.
  if (edits.every((edit) => edit.hunks === '' && edit.operation !== 'move')) return undefined;
  const patch = edits.map(section).join('');
  if (Buffer.byteLength(patch) <= MAX_PATCH) return patch;
  // Only the end goes: without its middle a patch no longer parses.
  const start = Buffer.from(patch).subarray(0, MAX_PATCH - Buffer.byteLength(CUT)).toString();
  return start.slice(0, start.lastIndexOf('\n')) + CUT;
}

function section({ operation, path, oldPath = path, hunks }: FileEdit): string {
  const [before, after] = [fileName('a', oldPath), fileName('b', path)];
  const header = [`diff --git ${before} ${after}`];
  if (operation === 'add') header.push('new file mode 100644');
  if (operation === 'delete') header.push('deleted file mode 100644');
  // T3 draws a move only with this line, and only asks whether it says 100%: Droid does not tell the share.
  // No `rename to`, for which T3 would show the absolute path.
  if (operation === 'move') header.push(`similarity index ${hunks === '' ? 100 : 99}%`);
  if (hunks !== '') header.push(`--- ${operation === 'add' ? '/dev/null' : before}`, `+++ ${operation === 'delete' ? '/dev/null' : after}`);
  return `${header.join('\n')}\n${hunks === '' || hunks.endsWith('\n') ? hunks : `${hunks}\n`}`;
}

/** The absolute path keeps its slash after `a/`: T3 needs it to shorten the name to the workspace. */
function fileName(side: 'a' | 'b', path: string): string {
  const name = `${side}/${path}`;
  return /[\s"\\]/.test(name) ? JSON.stringify(name) : name;
}
