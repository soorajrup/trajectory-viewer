// Review build: what the app says where there is nothing to show, and what to do next. Ours.
//
// An empty table teaches nothing. Each of these says why the place is empty
// and gives the next step, with the command to run where there is one. The
// commands are the ones chapter one of the guide teaches.

import { Link } from "react-router";

import { CommandLine } from "./clipboard";
import { DEMO_COMMAND, ON_SHARE } from "./guide-lessons";
import { HelpLink, helpTo } from "./help-link";

const LINK = "rounded-sm underline underline-offset-2 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring";

/** The folder the tool was started on holds no jobs. */
export function NoJobsHelp() {
  if (ON_SHARE) {
    return (
      <div className="mx-auto w-full max-w-xl text-left text-sm" data-review-empty="no-jobs">
        This share holds no jobs. Ask the person who shared it to share the job again.
      </div>
    );
  }
  return (
    <div className="mx-auto w-full max-w-xl space-y-3 text-left text-sm" data-review-empty="no-jobs">
      <p>This tool reviews Harbor trials that are files in the folder it was started on. There are none here now. Three ways to get some:</p>
      <div className="space-y-1">
        <div>Download a trial or a job from Harbor Hub, from the address of its page:</div>
        <CommandLine command="trajectory-review fetch <address>" />
      </div>
      <div className="space-y-1">
        <div>Or with Harbor's own command, then open the folder it wrote:</div>
        <CommandLine command="harbor hub job download <job-id> -o <dir>" />
      </div>
      <div className="space-y-1">
        <div>Or try the demo job of made-up trials:</div>
        <CommandLine command={DEMO_COMMAND} />
      </div>
      <p>
        If the jobs were moved after the tool started, stop it and start it again on the folder that holds them.{" "}
        <Link to={helpTo("get-trials")} className={LINK}>
          How to get trials, step by step
        </Link>
      </p>
    </div>
  );
}

/** A job folder with no trial folders in it. */
export function NoTrialsHelp({ jobName }: { jobName: string }) {
  return (
    <div className="space-y-3 rounded-md border px-3 py-3 text-sm" data-review-empty="no-trials">
      <p>
        <span className="font-medium">This job has no trials.</span> A job folder holds one folder per trial (<code className="font-mono text-xs">result.json</code> beside{" "}
        <code className="font-mono text-xs">agent/</code> and <code className="font-mono text-xs">verifier/</code>), and <span className="font-mono">{jobName}</span> has none.
      </p>
      {ON_SHARE ? (
        <p className="text-muted-foreground">Ask the person who shared it to share the job folder again, with its trials.</p>
      ) : (
        <>
          <p className="text-muted-foreground">If the job is still running, its trials appear as they finish: reload the page. To get a finished job whole from Harbor Hub:</p>
          <CommandLine command="trajectory-review fetch <address> --job" />
          <p>
            <Link to={helpTo("get-trials")} className={LINK}>
              What a job folder holds
            </Link>
          </p>
        </>
      )}
    </div>
  );
}

/** A trial with no trajectory file: there are no steps to review, and the rest of the page still works. */
export function NoTrajectoryHelp() {
  return (
    <div className="mx-auto mt-3 w-full max-w-xl space-y-2 text-left text-sm" data-review-empty="no-trajectory">
      <p>
        Without a trajectory there are no steps, failure marks, flags or file changes to show. This is what a trial looks like when it stopped before the agent ran: the
        Exception and Log tabs say why. Your verdict, at the bottom of the page, still works.
      </p>
      {!ON_SHARE && (
        <>
          <p className="text-muted-foreground">If the trial is on Harbor Hub and its files are incomplete here, download it again whole:</p>
          <CommandLine command="harbor hub trial download <trial-id> -o <dir> --overwrite" />
        </>
      )}
      <p>
        <Link to={helpTo("get-trials")} className={LINK}>
          What the app shows from each file of a trial
        </Link>
      </p>
    </div>
  );
}

/** The review queue with a query no trial matches. */
export function NoMatchHelp({ undecided, onClear, onUse }: { undecided: number; onClear: () => void; onUse: (query: string) => void }) {
  return (
    <div className="mx-auto w-full max-w-xl space-y-2 text-left text-sm" data-review-empty="no-match">
      <p className="text-foreground">{undecided > 0 ? "No trial matches this query for certain yet." : "No trial matches this query."}</p>
      {undecided > 0 && <p>The trials listed below cannot be decided yet: they are still being read, or do not record a value the query asks about.</p>}
      <p>
        Terms are joined with "and", so each one you add narrows the list. Take a term out, or{" "}
        <button type="button" className={LINK} onClick={onClear} data-review-empty-clear>
          clear the query
        </button>{" "}
        to see every trial. Queries to start from:{" "}
        {["pass:false", "flag:any", "-has:verdict"].map((query, index) => (
          <span key={query}>
            {index > 0 ? ", " : ""}
            <button type="button" className={`${LINK} font-mono text-xs`} onClick={() => onUse(query)}>
              {query}
            </button>
          </span>
        ))}
        .
      </p>
      <p>
        <HelpLink section="queue" about="queries" />
      </p>
    </div>
  );
}
