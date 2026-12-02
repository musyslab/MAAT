"""Run bounded Python and Java previews for the in-browser assignment editor.

Resolve the selected assignment and verify class access before accepting source
and standard input. Enforce source, input, output, and execution-time limits;
return captured execution results to the editor. Share language and upload-scope
rules with the submission upload feature.

Endpoints use /api/ide/<handler_name>."""

from http import HTTPStatus
from src.repositories.assignment_repository import AssignmentRepository
from src.upload import current_user_is_enrolled_in_class
from src.upload import user_can_access_class_id
from src.upload import IDE_MAX_OUTPUT_BYTES
from src.upload import normalize_grader_language
from dependency_injector.wiring import Provide
from dependency_injector.wiring import inject
from flask import make_response
from flask import request
from flask.json import jsonify
from flask_jwt_extended import jwt_required
from src.core.blueprints import ide_api
from src.core.constants import GRADING_SCRIPT_PATH
from src.core.container import Container
from src.upload import parse_int
from src.upload import IDE_MAX_SOURCE_BYTES
from src.upload import IDE_MAX_STDIN_BYTES
from src.upload import IDE_TIMEOUT_SECONDS
from src.upload import editor_solution_settings, safe_upload_filename
import json
import os
import subprocess
import sys
import tempfile


# Resolve editor assignments and execute bounded preview runs.


# Resolve editor assignment context and cap captured interpreter output.


def resolve_ide_assignment(
    project_repo: AssignmentRepository,
    class_id: int,
    project_id: int,
    checkpoint_id: int = 0,
):
    """Resolve the assignment for the IDE.

    Inputs: project_repo, class_id, project_id, checkpoint_id."""
    # Handle the case where class_id <= 0 or project_id <= 0.
    if class_id <= 0 or project_id <= 0:
        return None, (
            {"message": "class_id and project_id are required"},
            HTTPStatus.BAD_REQUEST,
        )

    is_staff = user_can_access_class_id(class_id)
    # Handle the case where not is_staff and (not current_user_is_enrolled_in_class(class_id)).
    if not is_staff and not current_user_is_enrolled_in_class(class_id):
        return None, ({"message": "Access Denied"}, HTTPStatus.FORBIDDEN)

    project = project_repo.get_selected_project(project_id)
    # Handle the case where project is None or int(getattr(project, 'ClassId', 0) or 0) != class_id.
    if project is None or int(getattr(project, "ClassId", 0) or 0) != class_id:
        return None, (
            {"message": "Project does not belong to this class"},
            HTTPStatus.BAD_REQUEST,
        )

    checkpoint = None
    if checkpoint_id > 0:
        checkpoint = project_repo.get_checkpoint(checkpoint_id)

        # Handle the case where checkpoint is None.
        if checkpoint is None:
            return None, ({"message": "Checkpoint not found"}, HTTPStatus.NOT_FOUND)

        # Handle the case where int(getattr(checkpoint, 'ProjectId', 0) or 0) != project_id.
        if int(getattr(checkpoint, "ProjectId", 0) or 0) != project_id:
            return None, (
                {"message": "Checkpoint does not belong to this project"},
                HTTPStatus.BAD_REQUEST,
            )

        # Handle the case where not is_staff and (not bool(getattr(checkpoint, 'Enabled', True))).
        if not is_staff and not bool(getattr(checkpoint, "Enabled", True)):
            return None, ({"message": "Checkpoint is disabled"}, HTTPStatus.FORBIDDEN)

    owner = checkpoint if checkpoint is not None else project
    solution_path = ""

    try:
        solution_path = project_repo.get_project_path(
            project_id,
            checkpoint_id=(checkpoint_id if checkpoint is not None else None),
        )
    except Exception:
        solution_path = ""

    if not solution_path:
        solution_path = str(getattr(owner, "solutionpath", "") or "")

    effective_language = (
        getattr(owner, "Language", None) or getattr(project, "Language", None) or ""
    )

    editor_language, allow_multiple = editor_solution_settings(owner, solution_path)
    return {
        "editor_language": editor_language,
        "allow_multiple": allow_multiple,
        "project": project,
        "checkpoint": checkpoint,
        "language": editor_language or normalize_grader_language(effective_language, solution_path),
    }, None


def truncate_ide_output(value: str) -> tuple[str, bool]:
    """Handle truncate ide output for this component.

    Inputs: value."""
    encoded = str(value or "").encode("utf-8")
    # Handle the case where len(encoded) <= IDE_MAX_OUTPUT_BYTES.
    if len(encoded) <= IDE_MAX_OUTPUT_BYTES:
        return str(value or ""), False

    clipped = encoded[:IDE_MAX_OUTPUT_BYTES].decode(
        "utf-8",
        errors="ignore",
    )
    return clipped, True


# HTTP endpoints for the assignment IDE.


@ide_api.route('/ide_context', methods=["GET"])
@jwt_required()
@inject
def ide_context(
    project_repo: AssignmentRepository = Provide[Container.project_repo],
):
    """Return the IDE settings for the assignment.

    HTTP: GET /api/ide/ide_context.

    Inputs: project_repo."""
    class_id = parse_int(request.args.get("class_id"), 0)
    project_id = parse_int(request.args.get("project_id"), 0)
    checkpoint_id = parse_int(request.args.get("checkpoint_id"), 0)
    context, error = resolve_ide_assignment(
        project_repo,
        class_id,
        project_id,
        checkpoint_id,
    )

    if error is not None:
        payload, status = error
        return make_response(payload, status)

    language = str(context.get("language", "") or "")
    return jsonify(
        {
            "language": language,
            "python_ide_enabled": context["editor_language"] == "py",
            "ide_enabled": bool(context["editor_language"]),
            "allow_multiple": context["allow_multiple"],
            "default_filename": "Main.java" if language == "java" else "main.py",
            "execution_provider": "judge0",
        }
    )


@ide_api.route('/run_from_ide', methods=["POST"])
@jwt_required()
@inject
def run_from_ide(
    project_repo: AssignmentRepository = Provide[Container.project_repo],
):
    """Authorize an editor run and return bounded interpreter output.

    HTTP: POST /api/ide/run_from_ide.

    Inputs: project_repo.
    Invokes the configured external runner; preserve its timeout and output handling."""
    data = request.get_json(silent=True) or {}
    if not isinstance(data, dict):
        return make_response({"message": "Expected a JSON object"}, HTTPStatus.BAD_REQUEST)
    class_id = parse_int(data.get("class_id"), 0)
    project_id = parse_int(data.get("project_id"), 0)
    checkpoint_id = parse_int(data.get("checkpoint_id"), 0)
    context, error = resolve_ide_assignment(
        project_repo,
        class_id,
        project_id,
        checkpoint_id,
    )

    if error is not None:
        payload, status = error
        return make_response(payload, status)

    language = context["editor_language"]
    if not language:
        return make_response({"message": "No supported solution for the editor."}, HTTPStatus.BAD_REQUEST)

    files = data.get("files", [{"filename": data.get("filename", "main.py"), "source": data.get("source")}])
    if not isinstance(files, list) or not files or (len(files) > 1 and not context["allow_multiple"]):
        return make_response({"message": "Invalid number of editor files."}, HTTPStatus.BAD_REQUEST)

    sources = {}
    total_bytes = 0
    for file in files:
        if not isinstance(file, dict):
            return make_response({"message": "Expected a source file."}, HTTPStatus.BAD_REQUEST)
        name, source = file.get("filename"), file.get("source")
        if not isinstance(name, str) or not isinstance(source, str):
            return make_response({"message": "Each file needs a name and source text."}, HTTPStatus.BAD_REQUEST)
        safe_name = safe_upload_filename(name)
        if (len(name.encode("utf-8")) > 128 or not name.strip() or "/" in name or "\\" in name
                or not safe_name.endswith("." + language) or safe_name in sources):
            return make_response({"message": f"Use distinct .{language} filenames."}, HTTPStatus.BAD_REQUEST)
        total_bytes += len(source.encode("utf-8")) + len(name.encode("utf-8"))
        if total_bytes > IDE_MAX_SOURCE_BYTES:
            return make_response({"message": "The program is too large to preview."}, HTTPStatus.REQUEST_ENTITY_TOO_LARGE)
        sources[safe_name] = source
    if not any(source.strip() for source in sources.values()):
        return make_response({"message": "Enter code before running."}, HTTPStatus.BAD_REQUEST)

    stdin_text = data.get("stdin", "")
    if not isinstance(stdin_text, str) or "\x00" in stdin_text:
        return make_response({"message": "Program input must be text without null characters."}, HTTPStatus.BAD_REQUEST)

    # Return the response below when this validation or access check matches.
    if len(stdin_text.encode("utf-8")) > IDE_MAX_STDIN_BYTES:
        return make_response(
            {"message": "The program input is too large."},
            HTTPStatus.REQUEST_ENTITY_TOO_LARGE,
        )

    if not os.path.isfile(GRADING_SCRIPT_PATH):
        return make_response(
            {"message": "The Judge0 grading service is not configured."},
            HTTPStatus.SERVICE_UNAVAILABLE,
        )

    try:
        # Use temporary storage that is cleaned up automatically after this block.
        with tempfile.TemporaryDirectory(prefix="maat-ide-") as temp_dir:
            for name, source in sources.items():
                with open(os.path.join(temp_dir, name), "w", encoding="utf-8", newline="\n") as source_file:
                    source_file.write(source)

            process = subprocess.run(
                [
                    sys.executable,
                    GRADING_SCRIPT_PATH,
                    "IDE",
                    language,
                    stdin_text,
                    temp_dir,
                    "[]",
                ],
                cwd=temp_dir,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                timeout=IDE_TIMEOUT_SECONDS,
            )
    # Convert this failure into the fallback result or error response below.
    except subprocess.TimeoutExpired:
        return make_response(
            {"message": "Judge0 did not finish the program in time."},
            HTTPStatus.GATEWAY_TIMEOUT,
        )
    # Convert this failure into the fallback result or error response below.
    except OSError:
        return make_response(
            {"message": "The Judge0 grading service could not be started."},
            HTTPStatus.SERVICE_UNAVAILABLE,
        )

    # Return the response below when this validation or access check matches.
    if process.returncode != 0:
        return make_response(
            {"message": (process.stderr.strip() or "Judge0 could not run the program.")},
            HTTPStatus.BAD_GATEWAY,
        )

    try:
        result = json.loads(process.stdout or "{}")
    # Convert this failure into the fallback result or error response below.
    except json.JSONDecodeError:
        return make_response(
            {"message": "Judge0 returned an unreadable response."},
            HTTPStatus.BAD_GATEWAY,
        )

    if not isinstance(result, dict):
        return make_response(
            {"message": "Judge0 returned an invalid response."}, HTTPStatus.BAD_GATEWAY
        )

    response_payload = {}
    was_truncated = False

    # Process each field from ('stdout', 'stdout_transcript', 'stderr', 'compile_output').
    for field in ("stdout", "stdout_transcript", "stderr", "compile_output"):
        response_payload[field], field_truncated = truncate_ide_output(result.get(field, ""))
        was_truncated = was_truncated or field_truncated

    response_payload["truncated"] = was_truncated
    response_payload["waiting_for_input"] = bool(result.get("waiting_for_input", False))
    response_payload["execution_provider"] = "judge0"

    return jsonify(response_payload)
