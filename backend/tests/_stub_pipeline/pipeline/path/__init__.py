"""Inert stand-in for pipeline.path."""


class PathHandler:
    def __init__(self, *args, **kwargs):
        raise RuntimeError(
            "PathHandler is unavailable without the real 'pipeline' package."
        )
