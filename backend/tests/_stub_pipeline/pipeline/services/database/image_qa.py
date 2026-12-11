"""Inert stand-in for pipeline.services.database.image_qa: only the field names of
ImageQATable, copied from the stable pipeline (d675078) on 2026-12-11."""

_FIELDS = """
    id process_status_id created_at updated_at image_name image_type image_group
    image_path imageid m_epoch pipe_ver nightdate unit filter object exptime n_binning
    gain camera date_obs altitude azimuth ra dec sanity inspcomm rej_proc err_msgs
    ppflag clipmed clipstd clipmin clipmax sigmean edgevar uniform nhotpix ntotpix
    seeingmn seeingsd pa_quad pa_align isep_q2 isep_p95 i_recall bin0fwhm bin1fwhm
    bin2fwhm bin0mad bin1mad bin2mad unmatch rsep_rms rsep_q2 rsep_p95 awincrmn ellipmn
    numfrac zp_5 ezp_5 seeing peeing ellip rotang skyval skysig backval backsig backfrac
    backoff backsys backpeak backpksn egainemp egainsd backscl backn backref ntrailpx
    ntrailim zp_auto ezp_auto ul5_5 cov_5 stdnumb inf_filt inf_dezp inf_fil2 inf_dezf
    pntgdev padev wsep_q2 wsep_p95 nfltraw nfltused nfltuncf shifted shftscr sbitc00
    sbitc01 sbitc02 sbitc03 sbitc04 sbitc05 sbitc06 sbitc07 sbitc08 sbitc09 sbitc10
    sbitc11 sbitc12 sbitc13 sbitc14 sbitc15
""".split()


class ImageQATable:
    __annotations__ = dict.fromkeys(_FIELDS, object)
