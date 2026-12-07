# Runtime function inventory

The checkout at the time of this audit contained **2,646 physical lines** in the 11 top-level JavaScript modules in acp-evals. The [earlier audit](maintenance-audit.md) counted 2,409 before cleanup and 2,112 after that cleanup. The audited checkout had 534 more lines than that earlier snapshot on the same basis. Examples, tests, recorded fixtures, documentation and dependencies are outside this count.

| Module | Responsibility | LOC | Named | Anonymous | Inside functions | Outside functions |
|---|---|---:|---:|---:|---:|---:|
| [index.mjs](#indexmjs) | Single-trial staging, acpx execution and grading | 562 | 30 | 9 | 508 | 54 |
| [suite.mjs](#suitemjs) | Trial matrix, fingerprints, scheduling, resume and regrading | 561 | 34 | 34 | 508 | 53 |
| [evidence.mjs](#evidencemjs) | Tool calls, skill activation, usage, cost and arm comparisons | 504 | 26 | 10 | 470 | 34 |
| [recording.mjs](#recordingmjs) | Transcript validation, workspace hashing and recording integrity | 289 | 22 | 8 | 260 | 29 |
| [report.mjs](#reportmjs) | Report data, gates, progress output and exit codes | 213 | 10 | 26 | 194 | 19 |
| [cli.mjs](#climjs) | Commander commands, option conversion and dispatch | 181 | 15 | 5 | 140 | 41 |
| [results.mjs](#resultsmjs) | Portable manifests, cross-checks and grade binding | 178 | 11 | 12 | 158 | 20 |
| [schema.mjs](#schemamjs) | Zod schemas, refinements and defaults | 109 | 2 | 16 | 31 | 78 |
| [replay.mjs](#replaymjs) | Regrade a disposable copy of a recorded suite | 21 | 1 | 0 | 13 | 8 |
| [selection.mjs](#selectionmjs) | Shared trial filters | 14 | 1 | 3 | 7 | 7 |
| [workspace.mjs](#workspacemjs) | Staging exclusions and filesystem walking | 14 | 4 | 0 | 9 | 5 |
| **Total** | | **2646** | **156** | **123** | **2298** | **348** |

Named includes declarations, functions assigned to variables or properties, and methods. Anonymous includes inline callbacks and returned functions. A syntax-tree walk counted each function once. The last two columns partition every physical line, including blank lines and comments. Outside-function lines include imports, constants, schema declarations, exports and CLI startup.

## Removal decisions worth making first

| Decision | Affected code | Consequence |
|---|---|---|
| Store a trial once in the manifest | [comparisonsOf](../suite.mjs#L249-L274) emits a second view of cells. [mapPaths](../results.mjs#L72-L85) rewrites its arm paths and [readSuiteResults](../results.mjs#L144-L155) cross-checks those arms against cells. [compareArms](../evidence.mjs#L451-L504) already groups cells for reports. | Dropping the stored view changes suite.json and plan output. Paired quality and cost reports can still be derived from cells. |
| Give transcript decoding one owner | [createLineParser](../index.mjs#L180-L236), [loadEvents](../evidence.mjs#L16-L35) and [readTranscript](../recording.mjs#L110-L122) all decode JSONL. | Share decoding and line numbers. Failed runs need diagnostics for partial output. A completed recording still needs strict envelope, session and turn checks. |
| Remove one post-grading verification | [First check](../index.mjs#L538) and [second check](../index.mjs#L546) call the same full verifier. Only in-memory grade construction sits between them. | Keeping the check immediately before the write removes one workspace hash and transcript verification per graded trial. |
| Retire the public chunk-parser wrapper | [parseEventChunks](../index.mjs#L238-L251) spans 14 lines. The only callers found in this checkout are in [parser tests](../index.test.mjs#L177-L205). | A breaking export change. runTrial uses createLineParser directly. Coverage for chunk boundaries can move to that parser. |
| Centralize the explicit skill prompt | [explicitPrompt](../suite.mjs#L56-L60) formats the planned prompt. [prepareTrial](../index.mjs#L153) formats the same instruction again at execution. | One formatter can serve planning, standalone runs and suite runs. Keeping the resulting bytes identical preserves recording comparisons. |

## Function list

Each named row gives the inclusive source span and its responsibility. Nested names include their enclosing function. A span includes its nested callbacks, so use the module totals for additive LOC. The last column lists every anonymous function under its nearest named owner by callee and one-based line and column. Module-level callbacks appear under their binding. **API** marks a root package export, including the constructor of an exported class.

### index.mjs

| Function | Source lines | Span LOC | Responsibility | Anonymous functions |
|---|---:|---:|---|---|
| `workspacePath` | [23–33](../index.mjs#L23-L33) | 11 | Resolve a staging destination and reject paths outside the workspace or equal to its root. |  |
| `overlaps` | [35–37](../index.mjs#L35-L37) | 3 | Detect identical or nested staging destinations. |  |
| `isInside` | [39–42](../index.mjs#L39-L42) | 4 | Test whether a canonical target lies at or under a root. |  |
| `realpathOrThrow` | [44–50](../index.mjs#L44-L50) | 7 | Resolve a filesystem path and translate failure into an input diagnostic. |  |
| `assertClosedTree` | [52–56](../index.mjs#L52-L56) | 5 | Check that symlinks in a staged directory resolve inside that directory. |  |
| `assertDeclaredInput` | [58–73](../index.mjs#L58-L73) | 16 | Check symlink containment for the declared input file or tree. |  |
| `validateOptions` | [75–90](../index.mjs#L75-L90) | 16 | Validate a direct trial request and normalize its result path. | [every 77:53](../index.mjs#L77) |
| `prepareTrial` | [93–178](../index.mjs#L93-L178) | 86 | Validate sources and destinations, stage fixtures and instructions, write the prompt and construct the acpx invocation. | [map 114:34](../index.mjs#L114) |
| `createLineParser` | [180–236](../index.mjs#L180-L236) | 57 | Frame transcript chunks and track protocol negotiation, model selection, prompt errors and completion. | [split2 191:24](../index.mjs#L191) |
| `createLineParser.push` | [230](../index.mjs#L230) | 1 | Feed a chunk into the line parser. |  |
| `createLineParser.finish` | [231–234](../index.mjs#L231-L234) | 4 | End the stream and return the collected protocol facts. |  |
| `parseEventChunks` **API** | [238–251](../index.mjs#L238-L251) | 14 | Feed an iterable through the parser and expose its facts with public field names. |  |
| `emptyFacts` | [253–255](../index.mjs#L253-L255) | 3 | Obtain initial protocol facts by finishing an empty parser. |  |
| `descendantPids` | [257–260](../index.mjs#L257-L260) | 4 | Ask pidtree for descendants and handle unavailable process listings. | [catch 259:30](../index.mjs#L259) |
| `signalPid` | [262–268](../index.mjs#L262-L268) | 7 | Send a signal and absorb process-signalling errors. |  |
| `pidAlive` | [270–277](../index.mjs#L270-L277) | 8 | Probe whether a PID or process group still exists. |  |
| `terminateOwned` | [279–295](../index.mjs#L279-L295) | 17 | Terminate the owned subtree and POSIX process group, then escalate after a grace period. |  |
| `terminateOwned.deliver` | [283–287](../index.mjs#L283-L287) | 5 | Signal the group, known descendants and root. |  |
| `buildRecord` | [297–350](../index.mjs#L297-L350) | 54 | Convert transport, timing and ACP outcomes into run metadata and terminal status. |  |
| `writeRecord` | [352–388](../index.mjs#L352-L388) | 37 | Detect recorded tool access to evaluator results, archive the workspace, write run metadata and seal completed recordings. | [find 355:47](../index.mjs#L355), [some 355:102](../index.mjs#L355) |
| `rememberDiagnostic` | [390–397](../index.mjs#L390-L397) | 8 | Append a diagnostic to the trial’s stderr file when possible. |  |
| `runTrial` **API** | [399–462](../index.mjs#L399-L462) | 64 | Stage one trial, launch acpx with Execa, handle cancellation, parse recorded output and archive the result. | [setTimeout 435:28](../index.mjs#L435), [finally 437:38](../index.mjs#L437) |
| `runTrial.cancel` | [428–433](../index.mjs#L428-L433) | 6 | Initiate process-tree cleanup once and remember whether the deadline expired. |  |
| `runTrial.onAbort` | [434](../index.mjs#L434) | 1 | Route an external abort signal through cancellation. |  |
| `SetupError.constructor` **API** | [465–469](../index.mjs#L465-L469) | 5 | Construct the exported SetupError with its grader-specific name and code. |  |
| `isSetupError` | [472–474](../index.mjs#L472-L474) | 3 | Recognize grader setup failures by name or code. |  |
| `assertSafeWorkspaceLinks` | [476–482](../index.mjs#L476-L482) | 7 | Reject absolute or escaping symlinks in the grading copy. |  |
| `invokeAssertion` | [484–503](../index.mjs#L484-L503) | 20 | Create a disposable workspace, restore recorded empty directories, invoke one check and clean up. |  |
| `gradeTrial` **API** | [505–549](../index.mjs#L505-L549) | 45 | Verify a completed recording, run every named check, classify outcomes and persist the bound grade. | [every 543:30](../index.mjs#L543) |
| `inspectGrade` **API** | [551–557](../index.mjs#L551-L557) | 7 | Verify a recording and mark whether the saved grade matches the current recording and grader revision. |  |

### suite.mjs

| Function | Source lines | Span LOC | Responsibility | Anonymous functions |
|---|---:|---:|---|---|
| `hashBytes` | [22–24](../suite.mjs#L22-L24) | 3 | Hash arbitrary input bytes with SHA-256. |  |
| `hashTree` | [26–42](../suite.mjs#L26-L42) | 17 | Hash staged instruction files and symlink targets in the ordering used by existing fingerprints. | [groupBy 28:69](../suite.mjs#L28) |
| `hashTree.digest` | [30–39](../suite.mjs#L30-L39) | 10 | Visit sorted siblings recursively and feed entry types, paths and bytes into the tree hash. | [sort 31:79](../suite.mjs#L31) |
| `fingerprint` | [44–46](../suite.mjs#L44-L46) | 3 | Serialize a value to JSON and hash it. |  |
| `graderRevision` **API** | [48–54](../suite.mjs#L48-L54) | 7 | Fingerprint sorted check names, function source and the optional caller-supplied revision. | [sort 50:11](../suite.mjs#L50), [map 51:10](../suite.mjs#L51) |
| `explicitPrompt` | [56–60](../suite.mjs#L56-L60) | 5 | Add the workspace-relative skill path to the planned prompt for explicit activation. |  |
| `resolveKind` | [62–72](../suite.mjs#L62-L72) | 11 | Identify the instruction kind and check that its source has the required file layout. |  |
| `fixtureRecords` | [74–80](../suite.mjs#L74-L80) | 7 | Resolve fixture files, hash their contents and sort them by destination. | [map 75:45](../suite.mjs#L75), [sort 79:11](../suite.mjs#L79) |
| `prepareSuite` | [82–98](../suite.mjs#L82-L98) | 17 | Validate the suite, determine applicable modes and normalize each case and its repeat count. | [map 84:33](../suite.mjs#L84), [find 87:42](../suite.mjs#L87), [filter 93:32](../suite.mjs#L93) |
| `expand` | [100–156](../suite.mjs#L100-L156) | 57 | Expand cases, configurations, modes and repeats into trials with execution, replay and grader fingerprints. | [map 116:41](../suite.mjs#L116), [map 143:60](../suite.mjs#L143) |
| `harnessCap` | [158–164](../suite.mjs#L158-L164) | 7 | Choose the concurrency limit for a harness from its override or configurations. | [filter 162:38](../suite.mjs#L162), [map 162:115](../suite.mjs#L162) |
| `newRunId` | [166–168](../suite.mjs#L166-L168) | 3 | Generate a run directory ID from a timestamp and random suffix. |  |
| `attemptPath` | [170–172](../suite.mjs#L170-L172) | 3 | Derive a trial attempt directory from the run, cell and attempt number. |  |
| `makeAttempt` | [174–185](../suite.mjs#L174-L185) | 12 | Construct an initial attempt record with status, paths and fingerprints. |  |
| `latest` | [187–189](../suite.mjs#L187-L189) | 3 | Return the last attempt for a cell. |  |
| `readTerminal` | [191–193](../suite.mjs#L191-L193) | 3 | Load an attempt’s saved run metadata. |  |
| `classify` | [195–203](../suite.mjs#L195-L203) | 9 | Map the trial’s terminal status to a suite status, distinguishing interruption from timeout. |  |
| `reconcile` | [205–235](../suite.mjs#L205-L235) | 31 | Recover saved attempt state, verify completed recordings and allocate another attempt when required. |  |
| `countsOf` | [237–247](../suite.mjs#L237-L247) | 11 | Count cells by their latest execution status for the suite manifest. | [map 238:28](../suite.mjs#L238), [filter 241:30](../suite.mjs#L241), [filter 242:27](../suite.mjs#L242), [filter 243:30](../suite.mjs#L243), [filter 245:32](../suite.mjs#L245) |
| `comparisonsOf` | [249–274](../suite.mjs#L249-L274) | 26 | Build the manifest’s second view of trials, grouping modes and copying arm metadata. |  |
| `publish` | [276–313](../suite.mjs#L276-L313) | 38 | Project internal suite state into the manifest returned to callers and written to disk. | [map 285:31](../suite.mjs#L285), [map 306:37](../suite.mjs#L306) |
| `writeManifest` | [315–318](../suite.mjs#L315-L318) | 4 | Ensure the result directory exists and persist the current manifest. |  |
| `loadManifest` | [320–325](../suite.mjs#L320-L325) | 6 | Load an existing manifest and check that it belongs to the requested suite. |  |
| `emit` | [327–334](../suite.mjs#L327-L334) | 8 | Notify the observer and retain observer failures on the manifest. |  |
| `validateOptions` | [336–339](../suite.mjs#L336-L339) | 4 | Parse suite options with Zod and resolve the result directory. |  |
| `build` | [341–346](../suite.mjs#L341-L346) | 6 | Prepare the suite, expand its cells and apply selection. |  |
| `planSuite` **API** | [348–364](../suite.mjs#L348-L364) | 17 | Construct the selected trial manifest without executing a model. | [map 361:25](../suite.mjs#L361) |
| `restoreAttempts` | [366–379](../suite.mjs#L366-L379) | 14 | Copy prior attempt state into a newly planned cell. | [find 367:36](../suite.mjs#L367), [map 368:47](../suite.mjs#L368) |
| `trialEvent` | [381–401](../suite.mjs#L381-L401) | 21 | Project a cell’s identity, status, grade and diagnostics into a progress event. | [filter 383:60](../suite.mjs#L383), [map 398:29](../suite.mjs#L398) |
| `gradeCompleted` | [403–412](../suite.mjs#L403-L412) | 10 | Handle a reused attempt, regrading it when completed and emitting a reuse event. |  |
| `runCell` | [414–452](../suite.mjs#L414-L452) | 39 | Execute and grade one selected attempt, persist its transitions and emit progress events. |  |
| `schedule` | [454–472](../suite.mjs#L454-L472) | 19 | Apply global and per-harness p-limit queues and propagate execution failures. | [map 458:31](../suite.mjs#L458), [harnessLimit 462:25](../suite.mjs#L462), [globalLimit 462:43](../suite.mjs#L462) |
| `runSuite` **API** | [474–526](../suite.mjs#L474-L526) | 53 | Plan or resume a matrix, reconcile attempts, schedule selected trials and publish the final state. | [map 481:44](../suite.mjs#L481), [some 519:44](../suite.mjs#L519), [every 521:34](../suite.mjs#L521) |
| `gradeSuiteResults` | [528–561](../suite.mjs#L528-L561) | 34 | Match saved trials to the current plan and regrade selected completed recordings. | [map 533:44](../suite.mjs#L533), [map 535:41](../suite.mjs#L535), [some 543:13](../suite.mjs#L543) |

### evidence.mjs

| Function | Source lines | Span LOC | Responsibility | Anonymous functions |
|---|---:|---:|---|---|
| `metric` | [8–10](../evidence.mjs#L8-L10) | 3 | Wrap a measurement with its unit and provenance. |  |
| `unavailable` | [12–14](../evidence.mjs#L12-L14) | 3 | Describe which evidence field was unavailable. |  |
| `loadEvents` | [16–35](../evidence.mjs#L16-L35) | 20 | Parse JSONL into line-numbered events and distinguish a truncated tail from an invalid interior line. |  |
| `callsFromEvents` | [37–69](../evidence.mjs#L37-L69) | 33 | Merge ACP tool notifications and correlate filesystem requests with responses. | [map 52:59](../evidence.mjs#L52), [sort 68:61](../evidence.mjs#L68) |
| `readToolCalls` **API** | [72–76](../evidence.mjs#L72-L76) | 5 | Return ordered tool observations from a complete transcript. |  |
| `skillActivation` **API** | [78–97](../evidence.mjs#L78-L97) | 20 | Locate evidence of a completed skill read and report observed, ruled out or unknown. | [find 91:34](../evidence.mjs#L91), [some 94:40](../evidence.mjs#L94) |
| `usageUpdates` | [101–121](../evidence.mjs#L101-L121) | 21 | Collect usage notifications and usage fields attached to matched prompt responses. |  |
| `markUsage` | [123–125](../evidence.mjs#L123-L125) | 3 | Attach a source identifier to a normalized usage update. |  |
| `normalizeUsage` | [127–138](../evidence.mjs#L127-L138) | 12 | Map adapter-specific spellings into common token and call fields. | [every 136:34](../evidence.mjs#L136) |
| `numericField` | [140–174](../evidence.mjs#L140-L174) | 35 | Select the final cumulative value or sum deltas per usage field and detect incompatible values. |  |
| `contextSnapshot` | [176–200](../evidence.mjs#L176-L200) | 25 | Extract reported context usage and capacity with provenance. |  |
| `reportedCost` | [202–225](../evidence.mjs#L202-L225) | 24 | Read final reported amounts by currency and preserve mixed or incompatible values. | [map 215:44](../evidence.mjs#L215) |
| `estimateCost` | [227–248](../evidence.mjs#L227-L248) | 22 | Calculate cost from token counts and a dated model price table. |  |
| `tokenProvenance` | [250–255](../evidence.mjs#L250-L255) | 6 | Describe where a token or call count came from and how it was aggregated. |  |
| `readTelemetry` **API** | [257–300](../evidence.mjs#L257-L300) | 44 | Combine timing, prompts, tool calls, model calls, tokens, context and cost for a trial. | [filter 268:42](../evidence.mjs#L268) |
| `resultReady` | [302–304](../evidence.mjs#L302-L304) | 3 | Check whether a result directory exists. |  |
| `readGrade` | [306–314](../evidence.mjs#L306-L314) | 9 | Verify the recording and load its bound grade when the attempt is eligible. |  |
| `passCounts` | [316–325](../evidence.mjs#L316-L325) | 10 | Count passed and failed assertions for an arm. |  |
| `checkMap` | [327–331](../evidence.mjs#L327-L331) | 5 | Index assertion outcomes by check ID for comparison. |  |
| `attemptsOf` | [333–345](../evidence.mjs#L333-L345) | 13 | Select attempts compatible with the current execution and verify latest-attempt consistency. | [filter 339:33](../evidence.mjs#L339) |
| `numberField` | [347–351](../evidence.mjs#L347-L351) | 5 | Package baseline and treatment values and calculate a delta when comparable. |  |
| `costPerSuccess` | [353–377](../evidence.mjs#L353-L377) | 25 | Divide total attempt cost, including failed attempts, by successful attempts with compatible costs. |  |
| `identity` | [379–389](../evidence.mjs#L379-L389) | 11 | Project identifying fields shared by paired and unmatched comparison records. |  |
| `pairOf` | [391–449](../evidence.mjs#L391-L449) | 59 | Compare one baseline and treatment across assertions, effort and cost. |  |
| `pairOf.value` | [411–414](../evidence.mjs#L411-L414) | 4 | Read the same telemetry metric from both arms. |  |
| `compareArms` **API** | [451–504](../evidence.mjs#L451-L504) | 54 | Group comparable trial configurations, pair treatments with baselines and report unmatched cells and model counts. | [map 459:38](../evidence.mjs#L459), [filter 480:52](../evidence.mjs#L480) |

### recording.mjs

| Function | Source lines | Span LOC | Responsibility | Anonymous functions |
|---|---:|---:|---|---|
| `nonempty` | [9](../recording.mjs#L9) | 1 | Test for a non-blank string. |  |
| `validId` | [10](../recording.mjs#L10) | 1 | Accept a non-blank string or safe integer as a protocol identifier. |  |
| `hash` | [11](../recording.mjs#L11) | 1 | Compute a SHA-256 hex digest of input bytes. |  |
| `digest` | [12](../recording.mjs#L12) | 1 | Hash the JSON serialization of a recording manifest. |  |
| `requireRecording` | [14–16](../recording.mjs#L14-L16) | 3 | Throw the supplied diagnostic when a recording invariant fails. |  |
| `readRegular` | [18–21](../recording.mjs#L18-L21) | 4 | Check the file type and read its bytes. |  |
| `directoryParts` | [23–30](../recording.mjs#L23-L30) | 8 | Validate and split a recorded relative directory path. | [every 27:32](../recording.mjs#L27) |
| `workspaceSnapshot` | [32–73](../recording.mjs#L32-L73) | 42 | Compute the workspace hash and empty-directory list, accounting for directories omitted during checkout. |  |
| `workspaceSnapshot.visit` | [48–70](../recording.mjs#L48-L70) | 23 | Traverse entries in sorted order and hash their paths, types, file bytes, executable bits and link targets. |  |
| `restoreEmptyDirectories` | [77–87](../recording.mjs#L77-L87) | 11 | Recreate recorded empty directories inside a disposable workspace. |  |
| `modelFromConfigOptions` | [89–103](../recording.mjs#L89-L103) | 15 | Select the highest-priority current model option from an ACP configuration list. |  |
| `modelFromSessionResult` | [105–108](../recording.mjs#L105-L108) | 4 | Resolve the selected model from session configuration or the legacy model field. |  |
| `readTranscript` | [110–122](../recording.mjs#L110-L122) | 13 | Decode saved JSONL and require JSON-RPC 2.0 envelopes. | [flatMap 111:51](../recording.mjs#L111) |
| `exchange` | [124–144](../recording.mjs#L124-L144) | 21 | Find an ordered request and successful response while accounting for interleaved requests with the same ID. | [filter 125:34](../recording.mjs#L125) |
| `activeModel` | [146–168](../recording.mjs#L146-L168) | 23 | Resolve the model at prompt time from session setup and subsequent model changes. |  |
| `observedAgent` | [170–192](../recording.mjs#L170-L192) | 23 | Look for agent output, tool activity or an acknowledged filesystem or terminal request during the turn. | [some 172:20](../recording.mjs#L172), [find 189:49](../recording.mjs#L189) |
| `validateTranscript` | [194–217](../recording.mjs#L194-L217) | 24 | Check negotiation, session, prompt, stop reason, model and observed activity against the run. |  |
| `buildRecording` | [219–254](../recording.mjs#L219-L254) | 36 | Read and verify trial evidence, hash its four components and construct the recording manifest. | [every 229:40](../recording.mjs#L229) |
| `withRecordingError` | [256–262](../recording.mjs#L256-L262) | 7 | Wrap recording errors with a common message and preserve their cause. |  |
| `sealRecording` | [266–275](../recording.mjs#L266-L275) | 10 | Build the manifest, derive its recording ID and write recording.json. | [withRecordingError 267:29](../recording.mjs#L267) |
| `readVerifiedRecording` | [277–285](../recording.mjs#L277-L285) | 9 | Rebuild the manifest from saved evidence and compare its ID to the stored digest. | [withRecordingError 278:29](../recording.mjs#L278) |
| `verifyRecording` | [287–289](../recording.mjs#L287-L289) | 3 | Return the recording ID after full verification. |  |

### report.mjs

| Function | Source lines | Span LOC | Responsibility | Anonymous functions |
|---|---:|---:|---|---|
| `ratio` | [10–12](../report.mjs#L10-L12) | 3 | Package a count and its denominator. |  |
| `evidencePath` | [14–17](../report.mjs#L14-L17) | 4 | Produce a portable path for a report row’s evidence directory. |  |
| `rowFor` | [19–69](../report.mjs#L19-L69) | 51 | Combine one cell’s latest status, grade, diagnostics, telemetry and comparison into a report row. | [filter 28:43](../report.mjs#L28), [filter 29:47](../report.mjs#L29), [filter 30:43](../report.mjs#L30), [find 31:27](../report.mjs#L31), [filter 45:38](../report.mjs#L45), [filter 50:36](../report.mjs#L50), [map 50:81](../report.mjs#L50) |
| `evaluateGates` | [71–107](../report.mjs#L71-L107) | 37 | Apply quality and efficiency policies, accounting for missing evidence and allowed failures. | [some 89:18](../report.mjs#L89), [every 106:31](../report.mjs#L106) |
| `countsOf` | [109–129](../report.mjs#L109-L129) | 21 | Calculate report denominators and totals for attempts, grades, successes, errors and skips. | [filter 110:32](../report.mjs#L110), [filter 111:37](../report.mjs#L111), [filter 112:36](../report.mjs#L112), [filter 113:34](../report.mjs#L113), [reduce 114:44](../report.mjs#L114), [reduce 115:42](../report.mjs#L115), [filter 116:43](../report.mjs#L116), [filter 117:41](../report.mjs#L117), [filter 118:31](../report.mjs#L118) |
| `buildReport` **API** | [131–150](../report.mjs#L131-L150) | 20 | Load persisted results, filter trials, compute comparisons, build rows and evaluate gates. | [filter 134:52](../report.mjs#L134), [map 135:25](../report.mjs#L135), [filter 136:92](../report.mjs#L136), [map 137:26](../report.mjs#L137) |
| `effortText` | [152–156](../report.mjs#L152-L156) | 5 | Choose the displayed tool-call count, delta or unknown label. |  |
| `renderTable` **API** | [158–180](../report.mjs#L158-L180) | 23 | Render rows with cli-table3 and append evidence paths and diagnostics. |  |
| `createConsoleReporter` **API** | [182–201](../report.mjs#L182-L201) | 20 | Map trial and suite progress events to Consola records and attach an optional reporter. | [returned function 186:10](../report.mjs#L186) |
| `exitStatus` **API** | [203–212](../report.mjs#L203-L212) | 10 | Map interruption, infrastructure errors and unmet gates to the process exit code. | [filter 207:33](../report.mjs#L207), [some 208:21](../report.mjs#L208), [some 209:27](../report.mjs#L209) |

### cli.mjs

| Function | Source lines | Span LOC | Responsibility | Anonymous functions |
|---|---:|---:|---|---|
| `positive` | [23–29](../cli.mjs#L23-L29) | 7 | Parse a positive integer command-line argument. |  |
| `pathValue` | [31–34](../cli.mjs#L31-L34) | 4 | Require a non-empty path argument. |  |
| `addFilters` | [36–43](../cli.mjs#L36-L43) | 8 | Register the six repeatable trial selectors with Commander. | [option 38:80](../cli.mjs#L38) |
| `trialFilter` | [45–50](../cli.mjs#L45-L50) | 6 | Convert Commander option names and values to suite filter fields. | [filter 47:13](../cli.mjs#L47), [map 48:10](../cli.mjs#L48) |
| `loadExport` | [52–57](../cli.mjs#L52-L57) | 6 | Import a trusted suite or reporter module and resolve its named or default export. |  |
| `readPrices` | [59–64](../cli.mjs#L59-L64) | 6 | Parse a JSON price file and validate it with the price schema. |  |
| `finish` | [66–70](../cli.mjs#L66-L70) | 5 | Build a report, optionally write report.json and pass it to the output handler. |  |
| `present` | [72–77](../cli.mjs#L72-L77) | 6 | Emit JSON or text, print reporter errors and compute the exit status. |  |
| `plan` | [79–94](../cli.mjs#L79-L94) | 16 | Print the selected trial matrix and counts. |  |
| `run` | [96–116](../cli.mjs#L96-L116) | 21 | Load the suite and reporter, wire SIGINT, run the recording matrix and write its report. |  |
| `run.interrupt` | [104](../cli.mjs#L104) | 1 | Translate SIGINT into an abort request. |  |
| `grade` | [118–125](../cli.mjs#L118-L125) | 8 | Regrade selected stored results and write their report. |  |
| `report` | [127–129](../cli.mjs#L127-L129) | 3 | Load and print a report for an existing result directory. |  |
| `main` | [131–174](../cli.mjs#L131-L174) | 44 | Register the five Commander commands and their options, dispatch and return the exit code. | [action 162:20](../cli.mjs#L162) |
| `main.action` | [141–143](../cli.mjs#L141-L143) | 3 | Wrap command handlers so their return value sets the CLI exit status. | [returned function 141:29](../cli.mjs#L141) |

### results.mjs

| Function | Source lines | Span LOC | Responsibility | Anonymous functions |
|---|---:|---:|---|---|
| `readJson` | [7–14](../results.mjs#L7-L14) | 8 | Parse a JSON file and return null for a missing file. |  |
| `regularJson` | [16–21](../results.mjs#L16-L21) | 6 | Check for a regular file before reading optional JSON. |  |
| `recordingContext` | [27–36](../results.mjs#L27-L36) | 10 | Identify the suite, run, cell, attempt and fingerprints to which a recording belongs. |  |
| `verifyAttempt` | [38–53](../results.mjs#L38-L53) | 16 | Verify the recording’s identity and compare the current attempt with its cell and prompt. |  |
| `readBoundGrade` | [55–70](../results.mjs#L55-L70) | 16 | Check grade schema, recording ID, revision and internal consistency of assertion outcomes. | [some 62:30](../results.mjs#L62), [map 65:37](../results.mjs#L65), [every 66:48](../results.mjs#L66) |
| `mapPaths` | [72–85](../results.mjs#L72-L85) | 14 | Transform result paths across cells, attempts and comparison arms. | [map 75:31](../results.mjs#L75), [map 78:35](../results.mjs#L78), [map 80:43](../results.mjs#L80), [map 82:63](../results.mjs#L82) |
| `writeSuiteResults` | [87–90](../results.mjs#L87-L90) | 4 | Convert paths to portable form and persist suite.json. | [mapPaths 88:39](../results.mjs#L88) |
| `resolveResult` | [92–104](../results.mjs#L92-L104) | 13 | Validate each stored path component and resolve the result directory under the root. | [some 94:56](../results.mjs#L94) |
| `localResultPath` | [106–111](../results.mjs#L106-L111) | 6 | Normalize an input result path and validate it against the root. |  |
| `readSuiteResults` | [113–172](../results.mjs#L113-L172) | 60 | Validate cells, attempts, comparison arms and counts, resolve paths and verify completed recordings. | [some 150:94](../results.mjs#L150), [some 162:35](../results.mjs#L162), [mapPaths 165:39](../results.mjs#L165) |
| `writeJsonFile` | [174–178](../results.mjs#L174-L178) | 5 | Reject an existing symlink and atomically write formatted JSON. |  |

### schema.mjs

| Function | Source lines | Span LOC | Responsibility | Anonymous functions |
|---|---:|---:|---|---|
| `validateAllowedTools` | [16–20](../schema.mjs#L16-L20) | 5 | Validate tool names, uniqueness and compatibility with acpx’s comma-separated list. |  |
| `uniqueIds` | [70–80](../schema.mjs#L70-L80) | 11 | Add a Zod refinement that identifies duplicate case or configuration IDs. | [superRefine 71:45](../schema.mjs#L71) |

| Module binding | Anonymous functions |
|---|---|
| `modelRates` | [refine 5:11](../schema.mjs#L5) |
| `toolName` | [refine 13:43](../schema.mjs#L13) |
| `toolList` | [refine 14:43](../schema.mjs#L14) |
| `nonBlank` | [refine 22:36](../schema.mjs#L22) |
| `safeId` | [refine 25:11](../schema.mjs#L25) |
| `check` | [custom 28:24](../schema.mjs#L28) |
| `checksSchema` | [refine 31:11](../schema.mjs#L31) |
| `caseSchema` | [refine 44:13](../schema.mjs#L44) |
| `configurationSchema` | [transform 56:66](../schema.mjs#L56) |
| `suiteSchema` | [transform 86:46](../schema.mjs#L86), [transform 87:50](../schema.mjs#L87), [transform 88:42](../schema.mjs#L88) |
| `suiteOptionsSchema` | [transform 103:50](../schema.mjs#L103), [transform 104:57](../schema.mjs#L104), [custom 108:22](../schema.mjs#L108) |

### replay.mjs

| Function | Source lines | Span LOC | Responsibility | Anonymous functions |
|---|---:|---:|---|---|
| `replaySuite` **API** | [9–21](../replay.mjs#L9-L21) | 13 | Verify the source, copy the recording suite, regrade and report from the copy, then clean it up. |  |

### selection.mjs

| Function | Source lines | Span LOC | Responsibility | Anonymous functions |
|---|---:|---:|---|---|
| `selectTrials` | [8–14](../selection.mjs#L8-L14) | 7 | Match cells against the supplied filter fields and reject empty selections. | [filter 10:72](../selection.mjs#L10), [filter 11:33](../selection.mjs#L11), [every 11:58](../selection.mjs#L11) |

### workspace.mjs

| Function | Source lines | Span LOC | Responsibility | Anonymous functions |
|---|---:|---:|---|---|
| `stagePath` | [5](../workspace.mjs#L5) | 1 | Exclude .git, node_modules and evals by basename while copying staged inputs. |  |
| `treeEntries` | [7–14](../workspace.mjs#L7-L14) | 8 | Configure fs.walk to enumerate staged entries or symlinks without following links. |  |
| `treeEntries.included` | [8](../workspace.mjs#L8) | 1 | Decide whether to visit an entry under the staging exclusions. |  |
| `treeEntries.entryFilter` | [12](../workspace.mjs#L12) | 1 | Select returned tree entries, optionally limiting them to symlinks. |  |
