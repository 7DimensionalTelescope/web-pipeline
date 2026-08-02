"""Inert stand-in for pipeline.services.scheduler."""


class Scheduler:
    def __init__(self, *args, **kwargs):
        raise RuntimeError(
            "Scheduler is unavailable without the real 'pipeline' package."
        )
