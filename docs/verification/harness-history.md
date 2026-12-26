# One-shot ACP history checks

> Historical observations from the pre-v3 runner. These checks do not establish how current adapters store sessions.

The checks ran on macOS with acpx 0.23.0. Each reviewer received a small JavaScript function with an inclusive closing-hour comparison. The expected answer gave hour 18, actual `true`, expected `false`, and a receipt available only in the file.

| Harness | Check | Result after exit |
| --- | --- | --- |
| Cursor CLI 2026.12.04-3564be9 | The signed-in reviewer found the defect. Its ID was visible in the temporary ACP store while the command ran. A separate `acp-evals record` trial passed the same checks. | The temporary profile was gone. A new ACP connection returned zero sessions for the test workspace. The ordinary store kept its original IDs. The eval recording replayed offline. |
| Grok Build 2.0.13 | The signed-in ACP reviewer read the fixture and returned its receipt. A control run showed the session files under a separate Grok home. | The ordinary Grok session directory had no matching ID. A new ACP connection returned zero sessions for the test workspace. |
| GitHub Copilot CLI 1.0.122 | The signed-in ACP reviewer read the fixture and returned its receipt. A control run wrote a session and index under a separate Copilot home. | The ordinary session directory and SQLite index had zero matches for the ID. A new ACP connection returned zero sessions for the test workspace. The profile disabled account sync. |
| Gemini CLI 0.73.0 | The real CLI sent a prompt to a local API fixture and returned its receipt over ACP. A control run wrote the session under `.gemini/tmp` in the test home. | The ordinary chat files had no matching session. The installed adapter does not implement `session/list`. An account-backed attempt stopped before a model turn because the host had no Gemini credential. |

To repeat a review, put a unique receipt in a fixture and ask the reviewer to read it. Run the [one-shot command](../reference.md#one-shot-sessions) with `--format json`. Capture the ID from `session/new`, the answer from `agent_message_chunk`, and the final `stopReason`. Open a fresh connection with the ordinary profile and check that ID. For Gemini, inspect the chat files under the original user profile. For Copilot, also query the `sessions` table in the original `session-store.db`. These checks cover local history and the requested sync settings. Hosted service retention was outside the test.
