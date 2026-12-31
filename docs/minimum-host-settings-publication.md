# Minimum Host settings publication limitation

This is an unresolved availability boundary, separate from directory reconstruction and late Status publication. Settings ownership and transaction protection remain strict.

## Retained failure

Candidate `ce8de6b5fc72469c68a52b73c221a172d4914724`, [run 41216434422](https://github.com/lengmh/DiffTracker/actions/runs/41216434422), completed with six passing jobs, a failed [VS Code 1.80 Host job](https://github.com/lengmh/DiffTracker/actions/runs/41216434422/job/124581819123) and dependent packaging skipped. Neither the run nor the failed job was retried to replace this result.

The existing isolated scope-settings fixture failed in its first stopped Save and Apply, before the new recovery scenarios. Its bounded trace records this sequence:

| Relative time | Observable state |
| --- | --- |
| 530–706 ms | monitoringScope update begins, expected Rules value publishes, API responds |
| 709 ms | watchInclude update begins; prior scope and exclusions are still present |
| 827 ms | configuration notification shows all three scope settings unset; settings.json is dirty at document version 3 |
| 933 ms | configuration notification again shows expected Rules, empty includes and the prior exclusions |
| 972 ms | update returns a latched ownership conflict; Apply has not run and automatic compensation is refused |

The prior exclusions remain present. The refused action preserves the effective scope, workspace files and review. The observed final values do not erase evidence that ownership was uncertain during publication.

## Second stopped Save failure (#90)

In [job 158243765407](https://github.com/lengmh/DiffTracker/actions/runs/51230908664/job/158243765407)
at `73f28ed`, the main 1.80.2 run passed and the separate publication comparison
failed. In the failing process `watchInclude` started at 790.3 ms. At 853.9 ms
all three Workspace values were unset while document version 3 was dirty.
The expected values reappeared at 899.6 ms, before the API response at 951.6 ms.
The action returned `partial` at 969.4 ms, with no Apply, third write or rollback.
These are Extension Host observations, not a capture of the workbench file read.

The controller regression pairs the clean unset-to-empty transition with the
same transition interrupted by a clear. In both cases the second API call
returns with identical settings. Only the clean case may write the exclusions
and commit the scope.

In the opt-in `DIFF_TRACKER_HOST_TRACE_PUBLICATION=1` comparison, the first
single-folder Save now emits `HOST-SETTINGS-PUBLICATION`. Relative to each
issued write, it compares **only the three scope keys** in the public
configuration, open document and disk file. `before`, `expected`, `all-unset`
and `other` describe values; empty bytes, invalid fixture JSON and read errors
are separate observations. A missing document is `null`. File notifications
are sampling opportunities, not proof that the pending call caused them.
Samples are bounded and sequential, not an atomic snapshot. Neither a match
nor the absence of a sampled empty file proves write ownership. The original
run does not enable this probe.

## What is established

At the failed ce8de6b checkpoint, `updateOwnedScopeSetting` was byte-identical to main/v0.8.13. The later P2 fix adds Status publication after late cleanup; its ownership checks and conflict latch remain unchanged. The preceding `3971ddc` candidate with the same production code passed its complete 1.80 Host job. A fresh local isolated scope-settings scenario passes. These comparisons narrow the issue but do not prove the intermittent publication problem fixed.

A separate local probe against the unmodified official 1.80.2 runtime performed 50 serial configuration API writes in a fresh synthetic workspace/profile, capturing configuration, disk and document metadata. It observed no all-unset publication. It is one bounded reproduction attempt, not a retry of the failed acceptance case or evidence of universal success.

Controlled tests of the actual controller method reproduce the CI decision: ordinary expected publication verifies; an all-unset notification followed by the expected state before API completion still refuses. A real external clear followed by the same expected state produces the same observable sequence and the same refusal. Whitelisting the all-unset state, ignoring intervening notifications, or trusting only eventual expected values would weaken that protection.

## Upstream mechanism and uncertainty

VS Code 1.80.2's [configuration service](https://github.com/microsoft/vscode/blob/1.80.2/src/vs/workbench/services/configuration/browser/configurationService.ts#L979) saves through a write queue and explicitly reloads configuration afterwards. Its [file-based configuration loader](https://github.com/microsoft/vscode/blob/1.80.2/src/vs/workbench/services/configuration/browser/configuration.ts#L202) also reacts to debounced filesystem events; a failed file read can supply an empty object, and loading resets the prior parsed settings. These independent reloads are consistent with the observed incomplete publication during a later API save.

The CI trace did not capture the workbench's actual file read result. A truncated/empty read, a read error or another stale reload cannot be distinguished from that trace, so none is claimed as the proven physical cause. There is no evidence that the fixture merely forgot to await its API promise: the controller observes both the API response and matching readback, and the unexpected publication happened while the subsequent write was still pending.

## Safe boundary

The current protocol intentionally refuses this uncertainty and permits a fresh, explicitly reviewed action once settings settle. The late-fence Status repair ensures a settled write cannot leave Apply disabled indefinitely. It does not automatically resume a failed Apply or grant consent to a newer request.

Guaranteeing successful single-action publication would require additional proof identifying the complete owned settings write, such as a versioned atomic JSONC publication protocol with document/disk ownership and preservation of unrelated settings. That is a broader change involving dirty editors, multi-root configuration files, external edits, compensation and the existing settings-event/baseline transaction proof. It must be designed and reviewed separately; weakening the existing readback fence or adding arbitrary sleeps is not such a proof.

## Retained workspace-membership variant

Runs [41315606852](https://github.com/lengmh/DiffTracker/actions/runs/41315606852) and [41317429658](https://github.com/lengmh/DiffTracker/actions/runs/41317429658) failed in the main 1.80.2 Scope Apply after its directory-lifecycle phases passed. The second trace records both workspace folders removed, an empty current list, then both folder names added again. Apply conservatively refuses because its workspace context changed. This callback is unchanged from main/v0.8.13; the production pause has not been relaxed. This is different from the earlier settings-ownership conflict and the separately retained directory-deletion failure.

The fixture creates the workspace file synchronously before launching any Host. Subsequent writes in this section use awaited `Configuration.update` calls with Workspace target. A bounded local observation of the original full scenario passed once. Its first seven writes were replayed once each with current code, main/v0.8.13 and a minimal schema-only extension without DiffTracker. Recorded start times differed from the plan by at most 8 ms; none emitted the all-folders-removed sequence. A separate main Scope execution, including the original Start/Stop/Apply actions, also passed once. These local controls do not reproduce the failed CI process's scheduling or establish a general failure rate.

Native file notifications did observe zero-byte workspace files during actual API writes, including without DiffTracker. The official 1.80.2 [workspace loader](https://github.com/microsoft/vscode/blob/1.80.2/src/vs/workbench/services/configuration/browser/configuration.ts#L721) schedules a file-event reload and parses file content, while [configuration writes](https://github.com/microsoft/vscode/blob/1.80.2/src/vs/workbench/services/configuration/browser/configurationService.ts#L979) also request a reload; [workspace publication](https://github.com/microsoft/vscode/blob/1.80.2/src/vs/workbench/services/configuration/browser/configurationService.ts#L780) can turn an empty folder list into membership events. An empty-file read is consistent with the observed sequence, but the failed workbench's actual read result has not been captured, so it is an inference rather than the established physical cause.

The original minimum Host process now has an opt-in, test-only diagnostic,
`DIFF_TRACKER_HOST_TRACE_WORKSPACE=1`. It enables supported `--log trace` logging
and observes public folder events plus bounded reads of the synthetic workspace
file. Disk samples distinguish empty bytes, invalid JSON, valid JSON with the
expected roots, and read errors. Physical root checks are Extension Host samples;
they are not the workbench's validation results. No workbench method is replaced,
no notification is injected, and the original assertions and exit status remain.

Only fixed metadata and counters are published. Raw workbench lines, paths,
settings and arguments are discarded; profile logs are scanned within finite
file/byte limits and are not uploaded. Standard logs can expose workspace read
errors, root-validation warnings and unscoped parser exceptions. They do not
expose successful workspace reads, normal parser output or successful root
validation. An absent error counter therefore does not prove that the workbench
read valid content. If failure recurs without a corresponding standard error,
the remaining evidence gap is the workbench's actual read/parse result; this
diagnostic does not justify clearing the context guard or claiming a Host fix.

## Independent loader and writer comparison for #90

The opt-in settings trace now reports an ordinal for each attempted write, a
wall-clock timestamp for comparison with a second process, and whether the API
key, value and Workspace target matched that proposal. Document open, change,
save and close observations share this ordinal. The ordinal associates samples
with an interval. It does not attribute filesystem events to the API caller.
The normal Extension Host trace therefore reports `workbenchReadObserved` and
`writerIdentified` as false.

A separate local comparison on Linux used VS Code 1.80.2 with an isolated
profile and a single synthetic folder. The original binary passed the ordinary
settings scenario and its opt-in comparison. A disposable copy logged the
configuration editor's model version and dirty state at the save boundary,
plus the byte count and classification of the value returned by the workbench
configuration loader and passed to the parser. The observer did not replace
the read result. This instrumentation is separate from the extension and CI.

| Controlled case | Workbench and document observations | Controller result |
| --- | --- | --- |
| Ordinary stopped Save | The second edit changed model version 2 to 3. The save received a dirty model, returned clean, and the loader and parser received the expected 210 bytes. | `applied`, three configuration updates |
| Known second writer | While version 3 was dirty, a test participant wrote `{}` to the fixture. The loader and parser both saw 2 bytes. After the unset notification the participant restored the prior 174 bytes. The save returned clean and the loader and parser received the expected 210 bytes. | `partial`, two updates, no Apply or compensation |

The second case demonstrates a real competing write with the same final
readback as the intended second update. It does not establish that a competing
writer caused either historical failure. The retained jobs lack workbench
read and writer records. Recovering those historical facts from the final
configuration is impossible. Keep the refusal and require a fresh reviewed
action. Any change to how the settings are committed needs separate review.

## Single-folder Apply Saved Request

For manually staged requests the fixture requires a matching configuration
notification, fresh Workspace readback, identical on-disk value and no dirty
settings document. The saved exclusions remain in noncanonical order so the
confirmed action still exercises the controller's own rewrite. In the observed
run `HOST-SAVED-REQUEST-PUBLICATION` has a separate event budget from the
first stopped Save. On refusal the test records outstanding calls and readback
at return and after passive observation. Late success never changes the result.

## Multi-root Host fixtures and diagnostics

The `prepare` fixture makes real Workspace updates. Before another fixture
write it checks the API result, matching configuration notification (unless
unchanged), fresh Workspace readback and a 250 ms quiet interval. This only
separates test setup writes. A change in root membership after setup starts
fails the fixture even if both roots return. The quiet interval is not an
ownership check and does not apply to the product's Save and Apply logic.

For failures in the traced `prepare` process, `HOST-WORKSPACE-FAILURE` retains
the error category and up to four allowlisted suite file names and line numbers,
including callers of shared wait helpers. `HOST-WORKSPACE-S4D` reports the
observation counts and failed checks by fixture group, type and operation
separately from the potentially oversized raw trace. For each failed row it
compares the pre-write text, review baseline and disk state, and counts
dispatches, read outcomes, updates, stores and removals. The pre-write text
comparison is `null` for creates and opaque files. A missing review row has
no comparable baseline (`null`). An unavailable snapshot is not a rejected read;
opaque files can legitimately return an unavailable text snapshot. A missing
method entry does not identify a native event loss, especially if the bounded
trace dropped records. The original exception still fails the process.

`HOST-WORKSPACE-WATCH` reports the disk, folder and effective exclusions
before and after the write. The excluded probe must remain silent **and** a
visible sibling in the same root must receive its own write. Neither probe
delivers events to the 18-file Whole Workspace acceptance scenario.

`DIFF_TRACKER_HOST_TRACE_PUBLICATION=1` enables a separate minimum-Host
comparison. `HOST-SCOPE-PUBLICATION` records timestamps, setting names and
targets, folder counts, byte lengths and hashes, not folder names, setting
values or file contents. The observer does not change API results, delay
notifications, retry writes or skip native assertions. A successful comparison
cannot replace a failed acceptance run. Determining what the workbench read
may still require separate upstream instrumentation.
