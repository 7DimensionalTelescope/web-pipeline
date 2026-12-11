"""Small fake of the PathHandler calls the site uses, on the roots of the stub pipeline.const.

Layout as the real handler predicts it: ``<obj>_<filter>_<night>.yml`` in ``<processed or ToO>/<night>/<obj>/<filter>``,
``<night>_<unit>.yml`` in ``<processed>/<night>`` with figures in ``<master_frame>/<night>/<unit>/figures``,
``<obj>_<filter>.yml`` (multi-epoch) in ``<coadd>/<obj>/<filter>``; an image name ``<obj>_<filter>_<night>...``
has its figures in ``<processed>/<night>/<obj>/<filter>/figures``. No directory is made.
"""

import os
import re

from .. import const

_NIGHT = re.compile(r"^\d{4}-\d{2}-\d{2}$")
NIGHT_CAP = "2027-01-10"
GUARD = True  # path-from-config raises for an absolute config path that is not the one it predicts


class PathHandler:
    def __init__(self, input=None, is_pipeline=True, **kwargs):
        self.changelog_dir = os.path.join(const.REF_DIR, "InstrumEvent")
        if input is None:
            return
        name = os.path.basename(input)
        stem, ext = os.path.splitext(name)
        parts = stem.split("_")
        night = next((p for p in parts if _NIGHT.match(p)), None)
        if night and night >= NIGHT_CAP:
            raise ValueError(f"Nightdate cap ({NIGHT_CAP}) reached for nightdate '{night}': consider moving to another disk.")
        processed = const.TOO_PROCESSED_DIR if input.startswith(const.TOO_PROCESSED_DIR + os.sep) else const.PROCESSED_DIR
        i = parts.index(night) if night else len(parts)
        obj, filt = ("_".join(parts[:i - 1]), parts[i - 1]) if i >= 2 else ("", None)
        if ext != ".yml":
            if not (night and obj):
                raise ValueError(f"Unrecognized input type for {input}")
            self._figure_dir = [os.path.join(processed, night, obj, filt, "figures")]
            return
        if i == 0 and len(parts) == 2:
            output_dir = os.path.join(processed, night)
            figure_dir = os.path.join(const.MASTER_FRAME_DIR, night, parts[1], "figures")
        elif obj:
            output_dir = os.path.join(processed, night, obj, filt) if night else os.path.join(const.COADD_DIR, obj, filt)
            figure_dir = os.path.join(output_dir, "figures")
        else:
            raise ValueError(f"Unrecognized input type for {input}")
        self._output_dir = [output_dir]
        self._figure_dir = [figure_dir]
        self._resolved_files = [os.path.join(output_dir, name)]
        if GUARD and os.path.isabs(input) and input != self._resolved_files[0]:
            raise ValueError(f"Misplaced config {input}: predicted {self._resolved_files[0]}")

    def get_changelog(self, unit=1):
        return os.path.join(self.changelog_dir, f"changelog_unit{unit}.txt")

    @staticmethod
    def log_file(config_file):
        return os.path.splitext(config_file)[0] + ".log"

    @staticmethod
    def debug_log_file(config_file):
        return os.path.splitext(config_file)[0] + "_debug.log"

    @staticmethod
    def comments_file(config_file):
        return os.path.splitext(config_file)[0] + ".txt"

    @staticmethod
    def product_roots():
        return [const.PROCESSED_DIR, const.TOO_PROCESSED_DIR, const.MASTER_FRAME_DIR, const.COADD_DIR]
