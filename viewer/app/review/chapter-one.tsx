// Review build: chapter one of the guide, drawn from its one source. Ours.
//
// The text is not written here. It is imported from the launcher's package
// (launcher/src/trajectory_review/chapter_one.json), the same file the
// `trajectory-review guide` command prints and docs/guide.md is written
// from, so the three cannot say different things. Everything in it is shown
// as text; a backtick pair marks code.

import { Fragment } from "react";

import chapter from "../../../launcher/src/trajectory_review/chapter_one.json";

import { CommandLine } from "./clipboard";

type Block =
  | { p: string }
  | { code: string }
  | { cmd: string; note?: string }
  | { list: string[] }
  | { tree: string[] }
  | { table: { head: string[]; rows: string[][] } }
  | { problems: { id: string; title: string; says: string; fix: string }[] };

interface Section {
  id: string;
  title: string;
  blocks: Block[];
}

export interface CommandGroup {
  group: string;
  items: { command: string; does: string; example: string }[];
}

export const CHAPTER_ONE = chapter as unknown as { id: string; title: string; intro: string[]; sections: Section[]; commands: CommandGroup[] };

/** Text with `code` marked by backticks, as elements. */
export function Marked({ text }: { text: string }) {
  const parts = text.split("`");
  return (
    <>
      {parts.map((part, index) =>
        index % 2 === 1 ? (
          <code key={index} className="rounded bg-muted px-1 py-0.5 font-mono text-[0.85em]">
            {part}
          </code>
        ) : (
          <Fragment key={index}>{part}</Fragment>
        ),
      )}
    </>
  );
}

function BlockView({ block }: { block: Block }) {
  if ("p" in block) {
    return (
      <p>
        <Marked text={block.p} />
      </p>
    );
  }
  if ("code" in block) {
    return <pre className="overflow-x-auto rounded-md border bg-muted/50 px-2 py-1.5 font-mono text-xs leading-5">{block.code}</pre>;
  }
  if ("cmd" in block) {
    return (
      <div className="space-y-1">
        <CommandLine command={block.cmd} />
        {block.note && (
          <p className="text-muted-foreground">
            <Marked text={block.note} />
          </p>
        )}
      </div>
    );
  }
  if ("list" in block) {
    return (
      <ul className="list-disc space-y-1 pl-5">
        {block.list.map((item) => (
          <li key={item}>
            <Marked text={item} />
          </li>
        ))}
      </ul>
    );
  }
  if ("tree" in block) {
    return (
      <pre className="overflow-x-auto rounded-md border bg-muted/50 px-2 py-1.5 font-mono text-xs leading-5" data-review-chapter-tree>
        {block.tree.join("\n")}
      </pre>
    );
  }
  if ("table" in block) {
    return (
      <div className="overflow-x-auto rounded-md border">
        <table className="w-full text-left text-sm">
          <thead>
            <tr className="border-b text-xs text-muted-foreground">
              {block.table.head.map((cell) => (
                <th key={cell} scope="col" className="px-2.5 py-1.5 font-medium">
                  {cell}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {block.table.rows.map((row) => (
              <tr key={row[0]} className="border-b align-top last:border-0">
                {row.map((cell, index) => (
                  <td key={index} className={index === 0 ? "w-2/5 px-2.5 py-1.5" : "px-2.5 py-1.5"}>
                    <Marked text={cell} />
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  }
  return (
    <dl className="space-y-2.5">
      {block.problems.map((problem) => (
        <div key={problem.id} className="rounded-md border px-2.5 py-2" data-review-chapter-problem={problem.id}>
          <dt className="font-medium">{problem.title}</dt>
          <dd className="mt-0.5 text-muted-foreground">
            The message starts: <span className="font-mono text-xs">"{problem.says}"</span>
          </dd>
          <dd className="mt-0.5">
            <Marked text={problem.fix} />
          </dd>
        </div>
      ))}
    </dl>
  );
}

/**
 * Chapter one. `only` shows some sections (the guide's first lesson shows the
 * steps and leaves the reference tables to the help page); `headingLevel` is
 * the level of each section's heading where it is shown.
 */
export function ChapterOne({ only, headingLevel = 3 }: { only?: readonly string[]; headingLevel?: 3 | 4 }) {
  const Heading = headingLevel === 3 ? "h3" : "h4";
  const sections = only ? CHAPTER_ONE.sections.filter((section) => only.includes(section.id)) : CHAPTER_ONE.sections;
  return (
    <div className="space-y-5" data-review-chapter-one>
      {!only && (
        <div className="space-y-2">
          {CHAPTER_ONE.intro.map((paragraph) => (
            <p key={paragraph}>
              <Marked text={paragraph} />
            </p>
          ))}
        </div>
      )}
      {sections.map((section) => (
        <section key={section.id} className="space-y-2" data-review-chapter-section={section.id}>
          <Heading className="font-medium">{section.title}</Heading>
          {section.blocks.map((block, index) => (
            <BlockView key={index} block={block} />
          ))}
        </section>
      ))}
    </div>
  );
}

/** Every command with what it does and one example. */
export function CommandList({ groups = CHAPTER_ONE.commands }: { groups?: CommandGroup[] }) {
  return (
    <div className="space-y-4" data-review-command-list>
      {groups.map((group) => (
        <div key={group.group} className="space-y-1.5">
          <div className="font-medium">{group.group}</div>
          <dl className="space-y-2">
            {group.items.map((item) => (
              <div key={item.command}>
                <dt className="font-mono text-xs">{item.command}</dt>
                <dd className="text-muted-foreground">{item.does}</dd>
                <dd className="mt-1">
                  <CommandLine command={item.example} />
                </dd>
              </div>
            ))}
          </dl>
        </div>
      ))}
    </div>
  );
}
