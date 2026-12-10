"""
Database connection module for the web pipeline backend.
Provides access to the pipeline database using the existing database services.
"""

import sys
from typing import List, Dict, Optional, Any
from datetime import datetime, timezone
from .const import FILTERS

# Add the pipeline path to sys.path to import the database services
pipeline_path = "/home/7dt/pipeline"
if pipeline_path not in sys.path:
    sys.path.insert(0, pipeline_path)

from pipeline.services.database import (  # type: ignore
    DatabaseHandler,
)

import threading

_handler = None
_handler_lock = threading.Lock()


def get_database_handler() -> DatabaseHandler:
    """Process-wide DatabaseHandler.

    Constructing one per request opened a fresh connection pool each time,
    which dominated the latency of every status/plot endpoint.
    """
    global _handler
    if _handler is None:
        with _handler_lock:
            if _handler is None:
                _handler = DatabaseHandler()
    return _handler


# ---------------------------------------------------------------------------
# v2 QA aggregation, pushed into Postgres
# ---------------------------------------------------------------------------
# For a range wider than GROUP_LIMIT days the API only ever returns one box per
# (nightdate, unit, filter). The pipeline's generic
# ``read_data_by_params_with_date_range`` cannot express that, so the old path
# selected every matching row and collapsed it in Python with numpy: a
# 7-month range pulled 214,689 rows across the wire to produce 2,649 boxes.
#
# PERCENTILE_CONT interpolates exactly like ``np.percentile``/``np.median``, so
# the numbers are identical to the Python implementation - only the transport
# and the memory go away.

# Only these may be interpolated into the SELECT list. The value also passes
# through psycopg's identifier quoting, but an explicit allow-list means an
# unknown parameter is a clean 400 instead of a database error, and it keeps
# the query planner-friendly column set visible in one place.
# Sourced from information_schema for pipeline.image_qa.
QA_NUMERIC_COLUMNS = frozenset({
    "altitude", "azimuth", "ra", "dec",
    "clipmed", "clipstd", "clipmin", "clipmax",
    "sigmean", "edgevar", "uniform", "nhotpix", "ntotpix",
    "seeingsd", "seeing", "seeingmn", "peeing",
    "pa_quad", "pa_align", "rotang",
    "isep_q2", "isep_p95", "i_recall",
    "rsep_rms", "rsep_q2", "rsep_p95",
    "bin0fwhm", "bin1fwhm", "bin2fwhm",
    "bin0mad", "bin1mad", "bin2mad",
    "unmatch", "awincrmn", "ellipmn",
    "zp_5", "ezp_5", "zp_auto", "ezp_auto",
    "ul5_5", "stdnumb", "skyval", "skysig",
    "exptime", "shftscr",
})


# The remaining image_qa columns (pipeline ImageQATable, stable 41ce296). The
# v2 reader puts requested names into its SELECT list unquoted, so a name must
# be in QA_COLUMNS before it gets there.
QA_OTHER_COLUMNS = frozenset({
    "id", "process_status_id", "created_at", "updated_at",
    "image_name", "image_type", "image_group", "image_path", "imageid",
    "m_epoch", "pipe_ver", "nightdate", "unit", "filter", "object",
    "n_binning", "gain", "camera", "date_obs",
    "sanity", "inspcomm", "rej_proc", "err_msgs", "ppflag",
    "numfrac", "ellip",
    "backval", "backsig", "backfrac", "backoff", "backsys", "backpeak",
    "backpksn", "egainemp", "egainsd", "backscl", "backn", "backref",
    "ntrailpx", "ntrailim", "cov_5",
    "inf_filt", "inf_dezp", "inf_fil2", "inf_dezf",
    "pntgdev", "padev", "wsep_q2", "wsep_p95",
    "nfltraw", "nfltused", "nfltuncf", "shifted",
    "sbitc00", "sbitc01", "sbitc02", "sbitc03", "sbitc04", "sbitc05",
    "sbitc06", "sbitc07", "sbitc08", "sbitc09", "sbitc10", "sbitc11",
    "sbitc12", "sbitc13", "sbitc14", "sbitc15",
})
QA_COLUMNS = QA_NUMERIC_COLUMNS | QA_OTHER_COLUMNS


def is_groupable_qa_param(param: str) -> bool:
    """True when ``param`` is a numeric image_qa column we can aggregate."""
    return param in QA_NUMERIC_COLUMNS


def is_qa_column(param: str) -> bool:
    """True when ``param`` is an image_qa column."""
    return param in QA_COLUMNS


def get_image_qa_grouped(
    param: str,
    image_type: str = "single",
    date_min: Optional[str] = None,
    date_max: Optional[str] = None,
) -> List[Dict[str, Any]]:
    """Per-(nightdate, unit, filter) box statistics for one QA parameter.

    Returns the same dict shape as ``utils.group_image_qa_with_stats``:
    ``{min, q1, median, q3, max, nightdate, unit, filter}``.
    """
    if not is_groupable_qa_param(param):
        raise ValueError(f"Unknown QA parameter: {param!r}")

    from psycopg import sql  # local import: only this path needs it

    handler = get_database_handler().image_qa

    where = [
        sql.SQL("image_type = %(image_type)s"),
        sql.SQL("{col} IS NOT NULL").format(col=sql.Identifier(param)),
        # Identical bounds to read_data_by_params_with_date_range, so switching
        # to this path cannot silently change which frames are included.
        sql.SQL("date_obs BETWEEN %(date_min)s::timestamp AND %(date_max)s::timestamp"),
    ]
    params: Dict[str, Any] = {
        "image_type": image_type,
        "date_min": date_min or "1900-01-01",
        "date_max": date_max or "2100-01-01",
    }

    # The non-grouped path drops non-100s darks after the fetch; do the same
    # here, before aggregating, or the boxes would mix exposure times.
    if image_type == "dark":
        where.append(sql.SQL("exptime = 100"))

    query = sql.SQL(
        """
        SELECT nightdate, unit, filter,
               MIN({col}) AS min,
               PERCENTILE_CONT(0.25) WITHIN GROUP (ORDER BY {col}) AS q1,
               PERCENTILE_CONT(0.50) WITHIN GROUP (ORDER BY {col}) AS median,
               PERCENTILE_CONT(0.75) WITHIN GROUP (ORDER BY {col}) AS q3,
               MAX({col}) AS max
        FROM image_qa
        WHERE {where}
        GROUP BY nightdate, unit, filter
        ORDER BY nightdate ASC NULLS FIRST, unit ASC, filter ASC
        """
    ).format(col=sql.Identifier(param), where=sql.SQL(" AND ").join(where))

    with handler.get_connection() as conn:
        with conn.cursor() as cur:
            cur.execute(query, params)
            rows = cur.fetchall()

    def _num(value):
        return float(value) if value is not None else None

    return [
        {
            "min": _num(row[3]),
            "q1": _num(row[4]),
            "median": _num(row[5]),
            "q3": _num(row[6]),
            "max": _num(row[7]),
            "nightdate": row[0],
            "unit": row[1],
            "filter": row[2],
        }
        for row in rows
    ]


class DatabaseV1Handler:
    """Database connection wrapper for the web pipeline backend"""

    def __init__(self):
        """Initialize database connection"""
        self.database_handler = get_database_handler().process_status

    
    def get_image_qa(self, param: Optional[str] = None, 
                                 date_min: Optional[str] = None, date_max: Optional[str] = None, group_limit: int = 14) -> List[Dict[str, Any]]:

        try:
            # Map parameter names to database column names
            param_to_column = {
                "seeing": "seeing",
                "zp": "zp",
                "zp_auto": "zp",  # v1 uses zp, not zp_auto
                "skyval": "skyval",
                "skysig": "skysig",
                "ul5": "ul5",
                "ul5_5": "ul5",  # v1 uses ul5, not ul5_5
                "astro_rms": "astro_rms",
                "rsep_rms": "astro_rms",  # v1 uses astro_rms
                "ellip": "ellip",
                "elong": "elong",
                "airmass": "airmass",
                "phot_nstars": "phot_nstars",
            }
            
            with self.database_handler.get_connection() as conn:
                with conn.cursor() as cur:
                    # Build WHERE clause for count and main queries
                    where_clauses = ["ps.processing_version = 'v1.0'"]
                    count_params = []
                    
                    if date_min:
                        where_clauses.append("DATE(sf.obstime) >= %s")
                        count_params.append(date_min)
                    
                    if date_max:
                        where_clauses.append("DATE(sf.obstime) <= %s")
                        count_params.append(date_max)
                    
                    where_clause = " AND ".join(where_clauses)

                    # Callers sometimes hand over the comma-split list from the
                    # query string; take the first entry rather than raising
                    # "unhashable type: list" on the lookup below.
                    if isinstance(param, (list, tuple)):
                        param = param[0] if param else None

                    if param not in param_to_column:
                        return []
                    db_column = param_to_column[param]
                    
                    # Force grouping if date filters are not specified (for performance)
                    force_grouping = not (date_min and date_max)
                    
                    # Check if date range is > group_limit days
                    date_range_large = False
                    if date_min and date_max:
                        try:
                            min_date = datetime.strptime(date_min, '%Y-%m-%d')
                            max_date = datetime.strptime(date_max, '%Y-%m-%d')
                            days_diff = (max_date - min_date).days
                            date_range_large = days_diff > group_limit
                        except ValueError:
                            pass
                    
                    # Skip count query if we're forcing grouping (optimization)
                    if not force_grouping:
                        # Check count to decide if we need grouping (for performance)
                        count_query = f"""
                            SELECT COUNT(*)
                            FROM survey_processedscienceframe ps
                            LEFT JOIN survey_scienceframe sf ON ps.raw_frame_id = sf.id
                            WHERE {where_clause}
                            AND ps.{db_column} IS NOT NULL
                        """
                        
                        if count_params:
                            cur.execute(count_query, tuple(count_params))
                        else:
                            cur.execute(count_query)
                        total_count = cur.fetchone()[0]
                    
                    # Base columns for the response shape
                    base_columns = [
                        "ps.processing_version as qa_type",
                        "sf.obstime as date_obs",
                        "fu.name as unit",
                        "f.name as filter",
                        "sf.object_name as object",
                        "DATE(sf.obstime)::text as run_date",
                    ]
                    
                    # Join with survey_scienceframe to get unit and object info
                    # Join with facility_filter to get filter name
                    # Join with facility_unit to get unit name
                    join_clause = """
                        LEFT JOIN survey_scienceframe sf ON ps.raw_frame_id = sf.id
                        LEFT JOIN facility_filter f ON sf.filter_id = f.id
                        LEFT JOIN facility_unit fu ON sf.unit_id = fu.id
                    """
                    
                    # If date range > group_limit days OR dates not specified, use grouping
                    if date_range_large or force_grouping:
                        # Group by date (day), unit, and filter, calculate statistics
                        query = f"""
                            SELECT 
                                ps.processing_version as qa_type,
                                DATE_TRUNC('day', sf.obstime) as date_obs,
                                fu.name as unit,
                                f.name as filter,
                                NULL as object,
                                DATE(sf.obstime)::text as run_date,
                                MIN(ps.{db_column}) as {param}_min,
                                PERCENTILE_CONT(0.25) WITHIN GROUP (ORDER BY ps.{db_column}) as {param}_q1,
                                PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY ps.{db_column}) as {param}_median,
                                PERCENTILE_CONT(0.75) WITHIN GROUP (ORDER BY ps.{db_column}) as {param}_q3,
                                MAX(ps.{db_column}) as {param}_max
                            FROM survey_processedscienceframe ps
                            {join_clause}
                            WHERE {where_clause}
                            AND ps.{db_column} IS NOT NULL
                            GROUP BY 
                                ps.processing_version,
                                DATE_TRUNC('day', sf.obstime),
                                fu.name,
                                f.name,
                                DATE(sf.obstime)
                            ORDER BY DATE_TRUNC('day', sf.obstime) DESC
                        """
                    else:
                        # No grouping needed, return all records
                        selected_columns = base_columns + [f"ps.{db_column}"]
                        
                        query = f"""
                            SELECT 
                                {', '.join(selected_columns)}
                            FROM survey_processedscienceframe ps
                            {join_clause}
                            WHERE {where_clause}
                            AND ps.{db_column} IS NOT NULL
                            ORDER BY sf.obstime DESC
                        """
                    
                    # Execute query with date parameters if provided
                    if count_params:
                        cur.execute(query, tuple(count_params))
                    else:
                        cur.execute(query)
                    rows = cur.fetchall()
                    
                    enhanced_records = []
                    should_group = date_range_large or force_grouping
                    
                    for row in rows:
                        if should_group:
                            # Grouped data: format as RFC 2822 and shift date based on filter index
                            date_obs_value = row[1]
                            filter_name = row[3]  # filter is at index 3
                            
                            # Get filter index and calculate shift
                            filter_shift = 0.0
                            if filter_name and filter_name in FILTERS:
                                filter_index = FILTERS.index(filter_name)
                                filter_shift = filter_index / (len(FILTERS) + 1)
                            
                            if isinstance(date_obs_value, datetime):
                                # Shift the date by filter_shift days
                                from datetime import timedelta
                                shifted_dt = date_obs_value + timedelta(days=filter_shift)
                                # Convert to UTC and format as RFC 2822
                                if shifted_dt.tzinfo:
                                    utc_dt = shifted_dt.astimezone(timezone.utc)
                                else:
                                    utc_dt = shifted_dt.replace(tzinfo=timezone.utc)
                                date_obs_formatted = utc_dt.strftime('%a, %d %b %Y %H:%M:%S GMT')
                            elif isinstance(date_obs_value, str):
                                # Try to parse and format
                                try:
                                    from dateutil import parser
                                    dt = parser.parse(date_obs_value)
                                    # Shift the date by filter_shift days
                                    from datetime import timedelta
                                    shifted_dt = dt + timedelta(days=filter_shift)
                                    if shifted_dt.tzinfo:
                                        utc_dt = shifted_dt.astimezone(timezone.utc)
                                    else:
                                        utc_dt = shifted_dt.replace(tzinfo=timezone.utc)
                                    date_obs_formatted = utc_dt.strftime('%a, %d %b %Y %H:%M:%S GMT')
                                except:
                                    date_obs_formatted = date_obs_value
                            else:
                                date_obs_formatted = None
                            
                            # Grouped data with statistics - use "median" as key, statistics at top level
                            record_dict = {
                                "qa_type": row[0],
                                "date_obs": date_obs_formatted,
                                "unit": row[2],
                                "filter": row[3],
                                "object": row[4],
                                "run_date": row[5],
                                "median": float(row[8]) if len(row) > 8 and row[8] is not None else None,
                                "min": float(row[6]) if len(row) > 6 and row[6] is not None else None,
                                "q1": float(row[7]) if len(row) > 7 and row[7] is not None else None,
                                "q3": float(row[9]) if len(row) > 9 and row[9] is not None else None,
                                "max": float(row[10]) if len(row) > 10 and row[10] is not None else None,
                            }
                        else:
                            # Not grouped: return datetime as-is (no formatting needed)
                            # Not grouped - return single value with parameter name
                            record_dict = {
                                "qa_type": row[0],
                                "date_obs": row[1],  # Return datetime as-is
                                "unit": row[2],
                                "filter": row[3],
                                "object": row[4],
                                "run_date": row[5],
                                param: float(row[6]) if len(row) > 6 and row[6] is not None else None,
                            }
                        enhanced_records.append(record_dict)
                    
                    return enhanced_records
                    
        except Exception as e:
            print(f"Error getting v1.0 science plot data: {e}")
            return []

