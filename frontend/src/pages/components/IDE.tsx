// Assignment editor and preview console for Python and Java.
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import CodeMirror from "@uiw/react-codemirror";
import { indentWithTab } from "@codemirror/commands";
import { java } from "@codemirror/lang-java";
import { python } from "@codemirror/lang-python";
import { indentUnit, syntaxTree } from "@codemirror/language";
import {
  Diagnostic,
  forEachDiagnostic,
  lintGutter,
  linter,
} from "@codemirror/lint";
import { oneDark } from "@codemirror/theme-one-dark";
import { EditorView, keymap, ViewUpdate } from "@codemirror/view";
import "../../styling/IDE.scss";

export type EditorFile = { id: number; filename: string; source: string };
export type EditorLanguage = "py" | "java";

function filenameError(file: EditorFile, files: EditorFile[], language: EditorLanguage) {
  const name = file.filename.trim();
  const extension = "." + language;
  const stem = name.slice(0, -extension.length);
  if (!stem || !name.toLowerCase().endsWith(extension) || /[\\/:*?"<>|\x00-\x1f]/.test(name) ||
      new TextEncoder().encode(name).length > 128) {
    return `Enter a valid filename ending in ${extension} (up to 128 bytes).`;
  }
  // The uploader replaces punctuation and spaces in the stem before grading.
  const storedStem = (value: string) => value.trim().slice(0, -extension.length)
    .trim().replace(/[^\p{L}\p{N}_-]/gu, "_");
  return files.some(other => other.id !== file.id && storedStem(other.filename) === storedStem(name))
    ? "These filenames would be saved with the same name." : "";
}

export function workspaceError(files: EditorFile[], language: EditorLanguage) {
  for (const file of files) {
    const error = filenameError(file, files, language);
    if (error) return `${file.filename || "Unnamed file"}: ${error}`;
  }
  return files.some(file => file.source.trim()) ? "" : "Enter code before running or submitting.";
}

export type IDERunRequest = {
  files: { filename: string; source: string }[];
  stdin: string;
};

export type IDERunResult = {
  stdout?: string;
  stdout_transcript?: string;
  stderr?: string;
  compile_output?: string;
  message?: string;
  truncated?: boolean;
  waiting_for_input?: boolean;
};

type IDEProps = {
  files: EditorFile[];
  language: EditorLanguage;
  allowMultiple: boolean;
  disabled?: boolean;
  onFilesChange: (files: EditorFile[]) => void;
  onRun: (request: IDERunRequest) => Promise<IDERunResult>;
};

// Describes the lint summary data expected by this file.
type LintSummary = {
  errors: number;
  warnings: number;
};

const MAX_PYTHON_LINE_LENGTH = 88;
const INPUT_EVENT_PATTERN =
  /\[\[\[MAAT_INPUT_B64:([A-Za-z0-9_-]*)\]\]\](?:\r?\n)?/g;

// Converts a recorded input event into the values used by the input transcript.
const decodeInputEvent = (encodedValue: string): string => {
  try {
    const base64Value = encodedValue.replace(/-/g, "+").replace(/_/g, "/");
    const paddedValue =
      base64Value + "=".repeat((4 - (base64Value.length % 4)) % 4);
    const bytes = Uint8Array.from(atob(paddedValue), (character) =>
      character.charCodeAt(0),
    );

    return new TextDecoder().decode(bytes);
  } catch {
    return "";
  }
};

// Formats console stdout for this view.
const formatConsoleStdout = (result: IDERunResult): string => {
  if (!result.stdout_transcript) return result.stdout ?? "";

  return result.stdout_transcript.replace(
    INPUT_EVENT_PATTERN,
    (_event, encodedValue: string) => `${decodeInputEvent(encodedValue)}\n`,
  );
};

// Checks whether execution paused to request another console input value.
const resultNeedsInput = (result: IDERunResult): boolean =>
  result.waiting_for_input ??
  /EOFError:\s*EOF when reading a line/i.test(result.stderr ?? "");

// Checks editor content and builds the Python diagnostics shown to the user.
const getPythonDiagnostics = (view: EditorView): Diagnostic[] => {
  const diagnostics: Diagnostic[] = [];
  const diagnosticKeys = new Set<string>();
  const { doc } = view.state;

  // Adds diagnostic for this view.
  const addDiagnostic = (diagnostic: Diagnostic) => {
    const key = `${diagnostic.from}:${diagnostic.to}:${diagnostic.severity}:${diagnostic.message}`;

    if (!diagnosticKeys.has(key)) {
      diagnosticKeys.add(key);
      diagnostics.push(diagnostic);
    }
  };

  const tree = syntaxTree(view.state);
  const isCodePosition = (position: number) => {
    for (let node: ReturnType<typeof tree.resolveInner> | null = tree.resolveInner(position, 1); node; node = node.parent) {
      if (node.name === "String" || node.name === "Comment") return false;
    }
    return true;
  };

  tree.iterate({
    enter: (node) => {
      if (!node.type.isError) return;

      addDiagnostic({
        from: node.from,
        to: node.to,
        severity: "error",
        message: "Python syntax error or incomplete statement.",
      });
    },
  });

  for (let lineNumber = 1; lineNumber <= doc.lines; lineNumber += 1) {
    const line = doc.line(lineNumber);
    const lineText = line.text;
    const trailingWhitespace = /[ \t]+$/.exec(lineText);
    const leadingWhitespace = /^[ \t]+/.exec(lineText)?.[0] ?? "";

    if (trailingWhitespace) {
      const from = line.from + trailingWhitespace.index;

      addDiagnostic({
        from,
        to: line.to,
        severity: "warning",
        message: "Remove trailing whitespace.",
      });
    }

    if (leadingWhitespace.includes("\t")) {
      addDiagnostic({
        from: line.from,
        to: line.from + leadingWhitespace.length,
        severity: "warning",
        message: "Use four spaces instead of tabs for Python indentation.",
      });
    }

    if (lineText.length > MAX_PYTHON_LINE_LENGTH) {
      addDiagnostic({
        from: line.from + MAX_PYTHON_LINE_LENGTH,
        to: line.to,
        severity: "warning",
        message: `Keep lines at or below ${MAX_PYTHON_LINE_LENGTH} characters.`,
      });
    }

    const bareExcept = /^\s*except\s*:/.exec(lineText);

    if (bareExcept && isCodePosition(line.from + lineText.indexOf("except"))) {
      const exceptOffset = lineText.indexOf("except");

      addDiagnostic({
        from: line.from + exceptOffset,
        to: line.from + exceptOffset + "except".length,
        severity: "warning",
        message: "Catch a specific exception instead of using a bare except.",
      });
    }

    const identityComparison = /(?:==|!=)\s*(None|True|False)\b/g;
    let comparisonMatch = identityComparison.exec(lineText);

    while (comparisonMatch) {
      if (!isCodePosition(line.from + comparisonMatch.index)) {
        comparisonMatch = identityComparison.exec(lineText);
        continue;
      }
      const comparedValue = comparisonMatch[1];

      addDiagnostic({
        from: line.from + comparisonMatch.index,
        to: line.from + comparisonMatch.index + comparisonMatch[0].length,
        severity: "warning",
        message:
          comparedValue === "None"
            ? 'Use "is None" or "is not None" for this comparison.'
            : `Use the ${comparedValue.toLowerCase()} value directly instead of comparing to it.`,
      });

      comparisonMatch = identityComparison.exec(lineText);
    }
  }

  return diagnostics;
};

// Formats issue count for this view.
const formatIssueCount = (count: number, singular: string) =>
  `${count} ${singular}${count === 1 ? "" : "s"}`;

// Provides the assignment editor, diagnostics, execution results, and interactive console input.
const IDE = ({
  files,
  language,
  allowMultiple,
  disabled = false,
  onFilesChange,
  onRun,
}: IDEProps) => {
  const [selectedId, setSelectedId] = useState(files[0].id);
  const [standardInput, setStandardInput] = useState("");
  const selected = files.find(file => file.id === selectedId) ?? files[0];
  const { filename, source } = selected;
  const languageName = language === "java" ? "Java" : "Python";
  const nameError = filenameError(selected, files, language);
  const updateFile = (change: Partial<Pick<EditorFile, "filename" | "source">>) =>
    onFilesChange(files.map(file => file.id === selected.id ? { ...file, ...change } : file));

  function addFile() {
    let index = 1;
    let name: string;
    do {
      name = language === "java" ? `Helper${index}.java` : `helper${index}.py`;
      index++;
    } while (files.some(file => file.filename === name));
    const id = files.reduce((largest, file) => Math.max(largest, file.id), 0) + 1;
    onFilesChange([...files, { id, filename: name, source: "" }]);
    setSelectedId(id);
  }

  // Keeps the values that drive this component’s display and user interactions in React state.
  const [sessionInput, setSessionInput] = useState<string>("");
  const [consoleInput, setConsoleInput] = useState<string>("");
  const [output, setOutput] = useState<string>("");
  const [isRunning, setIsRunning] = useState<boolean>(false);
  const [isWaitingForInput, setIsWaitingForInput] =
    useState<boolean>(false);
  const [runError, setRunError] = useState<string>("");
  const [lintSummary, setLintSummary] = useState<LintSummary>({
    errors: 0,
    warnings: 0,
  });
  // Keeps run program ref available across renders without triggering a state update.
  const runProgramRef = useRef<() => Promise<void>>(async () => undefined);
  // Keeps console input ref available across renders without triggering a state update.
  const consoleInputRef = useRef<HTMLInputElement>(null);
  const executionRef = useRef({ id: 0, running: false });

  useEffect(() => {
    executionRef.current.id += 1;
    executionRef.current.running = false;
    setIsRunning(false);
    setIsWaitingForInput(false);
    setSessionInput("");
    setConsoleInput("");
    setOutput("");
    setRunError("");
    return () => {
      executionRef.current.id += 1;
      executionRef.current.running = false;
    };
  }, [files, disabled, standardInput]);

  // Formats result for this view.
  const formatResult = (
    result: IDERunResult,
    waitingForInput: boolean,
  ): string => {
    const sections: string[] = [];
    const consoleStdout = formatConsoleStdout(result);

    if (consoleStdout) sections.push(consoleStdout);
    if (result.stderr && !waitingForInput) {
      sections.push(`Errors:\n${result.stderr}`);
    }
    if (result.compile_output) {
      sections.push(`Compiler output:\n${result.compile_output}`);
    }
    if (result.truncated) sections.push("[Output truncated]");
    if (result.message && sections.length === 0) sections.push(result.message);

    if (sections.length > 0) return sections.join("\n").trimEnd();
    if (waitingForInput) return "Program is waiting for input.";

    return "Program finished with no output.";
  };

  // Sends the editor program for execution and handles its returned result.
  const executeProgram = async (stdin: string, startsNewSession: boolean) => {
    if (disabled || executionRef.current.running) return;

    const error = workspaceError(files, language);
    if (error) {
      setRunError(error);
      return;
    }

    const runId = ++executionRef.current.id;
    executionRef.current.running = true;
    if (startsNewSession) {
      setSessionInput("");
      setConsoleInput("");
      setOutput("");
    }

    setIsRunning(true);
    setIsWaitingForInput(false);
    setRunError("");

    try {
      const result = await onRun({ files: files.map(({ filename, source }) => ({ filename: filename.trim(), source })), stdin });
      if (runId !== executionRef.current.id) return;
      const waitingForInput = resultNeedsInput(result);

      setOutput(formatResult(result, waitingForInput));
      setIsWaitingForInput(waitingForInput);

      if (!waitingForInput) {
        setSessionInput("");
        setConsoleInput("");
      }
    } catch (error: any) {
      if (runId !== executionRef.current.id) return;
      setIsWaitingForInput(false);
      setRunError(
        error?.response?.data?.message ||
        error?.message ||
        "The program could not be run.",
      );
    } finally {
      if (runId === executionRef.current.id) {
        executionRef.current.running = false;
        setIsRunning(false);
      }
    }
  };

  // Runs program for this view.
  const runProgram = async () => {
    await executeProgram(language === "java" ? standardInput : "", true);
  };

  // Supplies the entered console input so the program can continue running.
  const sendConsoleInput = async () => {
    if (disabled || executionRef.current.running || !isWaitingForInput) return;

    const submittedValue = consoleInput;
    const nextSessionInput = `${sessionInput}${submittedValue}\n`;

    setSessionInput(nextSessionInput);
    setConsoleInput("");
    setOutput((currentOutput) => {
      const separator = currentOutput.endsWith("\n") ? "" : " ";
      return `${currentOutput}${separator}${submittedValue}\n`;
    });

    await executeProgram(nextSessionInput, false);
  };

  runProgramRef.current = runProgram;

  // Synchronizes this component with the values listed in the dependency array.
  useEffect(() => {
    if (isWaitingForInput) consoleInputRef.current?.focus();
  }, [isWaitingForInput]);

  // Recomputes editor extensions only when its dependencies change.
  const editorExtensions = useMemo(
    () => [
      language === "py" ? python() : java(),
      oneDark,
      lintGutter(),
      linter(view => {
        if (language === "py") return getPythonDiagnostics(view);
        const issues: Diagnostic[] = [];
        syntaxTree(view.state).iterate({ enter(node) {
          if (node.type.isError) issues.push({ from: node.from, to: node.to,
            severity: "error", message: "Java syntax error or incomplete statement." });
        } });
        return issues;
      }, { delay: 250 }),
      indentUnit.of("    "),
      EditorView.lineWrapping,
      keymap.of([
        {
          key: "Mod-Enter",
          run: () => {
            void runProgramRef.current();
            return true;
          },
        },
        indentWithTab,
      ]),
    ],
    [language],
  );

  // Keeps the handle editor update callback stable until its dependencies change.
  const handleEditorUpdate = useCallback((update: ViewUpdate) => {
    let errors = 0;
    let warnings = 0;

    forEachDiagnostic(update.state, (diagnostic) => {
      if (diagnostic.severity === "error") errors += 1;
      if (diagnostic.severity === "warning") warnings += 1;
    });

    setLintSummary((current) => {
      if (current.errors === errors && current.warnings === warnings) {
        return current;
      }

      return { errors, warnings };
    });
  }, []);

  const filenameIsValid = !nameError;
  const lintStatus =
    lintSummary.errors > 0
      ? "error"
      : lintSummary.warnings > 0
        ? "warning"
        : "clean";
  const lintMessage =
    lintSummary.errors > 0 || lintSummary.warnings > 0
      ? [
        lintSummary.errors > 0
          ? formatIssueCount(lintSummary.errors, "error")
          : "",
        lintSummary.warnings > 0
          ? formatIssueCount(lintSummary.warnings, "warning")
          : "",
      ]
        .filter(Boolean)
        .join(", ")
      : "No issues found";

  // Renders the interface using the current data and interaction state.
  return (
    <section
      className="maat-ide"
      aria-labelledby="maat-ide-title"
    >
      <header className="maat-ide__header">
        <div className="maat-ide__heading-group">
          <span className="maat-ide__eyebrow">Built-in workspace</span>
          <h2 id="maat-ide-title" className="maat-ide__title">
            {languageName} IDE
          </h2>
          <p className="maat-ide__description">
            Run your {languageName} program here, then submit it for grading.
          </p>
        </div>

        <label className="maat-ide__filename-field">
          <span className="maat-ide__filename-label">File name</span>
          <input
            type="text"
            className={`maat-ide__filename-input ${filenameIsValid ? "" : "is-invalid"
              }`}
            value={filename}
            maxLength={128}
            disabled={disabled || isRunning}
            onChange={(event) => updateFile({ filename: event.target.value })}
            aria-invalid={!filenameIsValid}
            aria-describedby="maat-ide-filename-help"
          />
          <span
            id="maat-ide-filename-help"
            className={`maat-ide__filename-help ${filenameIsValid ? "" : "is-invalid"
              }`}
          >
            {filenameIsValid
              ? `Source file · .${language}`
              : nameError}
          </span>
        </label>
      </header>

      {allowMultiple && (
        <div className="maat-ide__files" role="group" aria-label="Program files">
          <div className="maat-ide__file-list">
            {files.map(file => (
              <button key={file.id} type="button" aria-pressed={file.id === selected.id}
                onClick={() => setSelectedId(file.id)}>
                {file.filename || "Unnamed file"}
              </button>
            ))}
          </div>
          <div className="maat-ide__file-actions">
            <button type="button" disabled={disabled || isRunning} onClick={addFile}>+ Add file</button>
            {files.length > 1 && (
              <button type="button" disabled={disabled || isRunning}
                aria-label={`Remove ${filename || "unnamed file"}`}
                onClick={() => {
                  if (source.trim() && !window.confirm(`Remove ${filename} and its code?`)) return;
                  const remaining = files.filter(file => file.id !== selected.id);
                  onFilesChange(remaining);
                  setSelectedId(remaining[0].id);
                }}>Remove file</button>
            )}
          </div>
        </div>
      )}

      <div className="maat-ide__workspace">
        <div className="maat-ide__editor-panel">
          <div className="maat-ide__panel-heading">
            <div>
              <span
                id="maat-ide-editor-label"
                className="maat-ide__panel-label"
              >
                Program
              </span>
              <span className="maat-ide__panel-caption">
                {languageName} source code
              </span>
            </div>

            <div
              className={`maat-ide__lint-status is-${lintStatus}`}
              role="status"
              aria-live="polite"
              aria-atomic="true"
              title={`Real-time ${languageName} diagnostics`}
            >
              <span
                className="maat-ide__lint-indicator"
                aria-hidden="true"
              />
              <span>{lintMessage}</span>
            </div>
          </div>

          <div
            id="maat-ide-editor"
            className="maat-ide__editor-shell"
            role="group"
            aria-labelledby="maat-ide-editor-label"
          >
            <CodeMirror
              key={selected.id}
              value={source}
              className="maat-ide__editor"
              extensions={editorExtensions}
              basicSetup={{
                bracketMatching: true,
                closeBrackets: true,
                foldGutter: true,
                highlightActiveLine: true,
                highlightActiveLineGutter: true,
                highlightSelectionMatches: true,
                lineNumbers: true,
              }}
              editable={!disabled && !isRunning}
              readOnly={disabled || isRunning}
              onChange={(value) => updateFile({ source: value })}
              onUpdate={handleEditorUpdate}
              placeholder={language === "java" ? "// Write Java here" : "# Write Python here"}
              aria-label={`Edit ${filename}`}
            />
          </div>

          <p className="maat-ide__editor-help">
            <span>Ctrl+Enter or Command+Enter runs the program.</span>
            <span>Tab indents with four spaces.</span>
            <span>Hover over a marker for lint details.</span>
          </p>
        </div>

        <aside className="maat-ide__io-panel">
          <div className="maat-ide__run-actions">
            {language === "java" && (
              <label className="maat-ide__stdin">Program input
                <textarea rows={3} value={standardInput} disabled={disabled || isRunning}
                  placeholder="Enter standard input before running"
                  onChange={event => setStandardInput(event.target.value)} />
              </label>
            )}
            <button
              type="button"
              className="maat-ide__run-button"
              disabled={disabled || isRunning}
              onClick={() => void runProgram()}
              aria-label="Run program without submitting it for grading"
            >
              <span className="maat-ide__run-icon" aria-hidden="true">
                {isRunning ? "…" : "▶"}
              </span>
              <span className="maat-ide__run-copy">
                <strong>
                  {isRunning ? "Running with Judge0..." : "Run program"}
                </strong>
                <small>Test only — does not submit</small>
              </span>
            </button>
          </div>

          <div
            className={`maat-ide__console ${runError ? "has-error" : ""
              }`}
            role="region"
            aria-labelledby="maat-ide-console-title"
            aria-live="polite"
          >
            <div className="maat-ide__console-heading">
              <h3
                id="maat-ide-console-title"
                className="maat-ide__console-title"
              >
                Output
              </h3>
              <span className="maat-ide__console-language">
                {runError
                  ? "Error"
                  : isWaitingForInput
                    ? "Input needed"
                    : isRunning
                      ? "Running"
                      : "Console"}
              </span>
            </div>
            {runError ? (
              <pre className="maat-ide__console-error">{runError}</pre>
            ) : (
              <div className="maat-ide__console-body">
                <pre className="maat-ide__console-output">
                  {output ||
                    (isRunning
                      ? "Running..."
                      : "Run the program to see output.")}
                </pre>

                {isWaitingForInput ? (
                  <div
                    className="maat-ide__console-input-form"
                    role="group"
                    aria-labelledby="maat-ide-console-input-label"
                  >
                    <label
                      id="maat-ide-console-input-label"
                      htmlFor="maat-ide-console-input"
                      className="maat-ide__console-input-label"
                    >
                      Program input
                    </label>
                    <div className="maat-ide__console-input-row">
                      <span
                        className="maat-ide__console-prompt"
                        aria-hidden="true"
                      >
                        &gt;
                      </span>
                      <input
                        ref={consoleInputRef}
                        id="maat-ide-console-input"
                        type="text"
                        className="maat-ide__console-input"
                        value={consoleInput}
                        disabled={disabled || isRunning}
                        onChange={(event) =>
                          setConsoleInput(event.target.value)
                        }
                        onKeyDown={(event) => {
                          if (
                            event.key !== "Enter" ||
                            event.nativeEvent.isComposing
                          ) {
                            return;
                          }

                          event.preventDefault();
                          event.stopPropagation();
                          void sendConsoleInput();
                        }}
                        autoComplete="off"
                        spellCheck={false}
                      />
                      <button
                        type="button"
                        className="maat-ide__console-send-button"
                        disabled={disabled || isRunning}
                        onClick={(event) => {
                          event.preventDefault();
                          event.stopPropagation();
                          void sendConsoleInput();
                        }}
                      >
                        Send
                      </button>
                    </div>
                  </div>
                ) : null}

                {isRunning && output ? (
                  <div
                    className="maat-ide__console-running"
                    role="status"
                  >
                    Continuing program...
                  </div>
                ) : null}
              </div>
            )}
          </div>
        </aside>
      </div>
    </section>
  );
};

export default IDE;
