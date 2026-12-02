"""Source-file rules for assignment solutions and file submissions."""

from os.path import splitext


SOURCE_LANGUAGES = {".java": "java", ".py": "python"}
GRADER_UPLOAD_EXTENSIONS = {"py": ".py", "java": ".java"}
ALLOWED_SOURCE_EXTS = SOURCE_LANGUAGES.keys()


def solution_language(filenames: list[str]) -> str:
    """Return the language of a valid, nonempty batch of solution filenames."""
    if not filenames:
        raise ValueError("No selected solution files")
    if len(set(filenames)) != len(filenames):
        raise ValueError("Solution filenames must be unique after sanitization")

    extensions = {splitext(name)[1].lower() for name in filenames}
    unsupported = extensions - ALLOWED_SOURCE_EXTS
    if unsupported:
        raise ValueError(f"Unsupported solution file type: {min(unsupported) or '(no extension)'}")
    if len(extensions) > 1:
        raise ValueError("Upload solution files for one language at a time.")

    return SOURCE_LANGUAGES[extensions.pop()]
