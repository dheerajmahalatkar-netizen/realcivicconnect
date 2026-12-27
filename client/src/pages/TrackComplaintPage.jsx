import React, { useState, useEffect } from 'react';
import { useSearchParams, Link } from 'react-router-dom';
import { useLanguage } from '../context/LanguageContext';
import { useAuth } from '../context/AuthContext';
import { 
  findComplaintByReferenceLocal, 
  supabase, 
  isSupabaseConfigured,
  getParentIssues,
  supportParentIssue,
  verifyComplaintResolution,
  DEPARTMENTS
} from '../services/supabase';
import { useToast } from '../context/ToastContext';
import { generateComplaintPDF } from '../services/pdfGenerator';
import { 
  Search, 
  Clock, 
  CheckCircle2, 
  AlertCircle, 
  MapPin, 
  Calendar, 
  ArrowRight,
  ShieldCheck, 
  User, 
  FileText,
  ExternalLink,
  ChevronRight,
  ThumbsUp,
  Building2,
  Layers,
  Sparkles,
  Download
} from 'lucide-react';

export const TrackComplaintPage = () => {
  const [searchParams] = useSearchParams();
  const initialRef = searchParams.get('ref') || '';
  const { language } = useLanguage();
  const { user } = useAuth();
  const { success, error: toastError } = useToast();

  const [query, setQuery] = useState(initialRef);
  const [complaint, setComplaint] = useState(null);
  const [parentIssue, setParentIssue] = useState(null);
  const [searched, setSearched] = useState(false);
  const [loading, setLoading] = useState(false);
  const [hasSupported, setHasSupported] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [showReopenForm, setShowReopenForm] = useState(false);
  const [reopenReason, setReopenReason] = useState('');
  const [reopenEvidence, setReopenEvidence] = useState(null);

  useEffect(() => {
    if (initialRef) {
      handleSearch(initialRef);
    }
  }, [initialRef]);

  const handleSearch = async (targetRef) => {
    const cleanRef = (targetRef || query).trim().toUpperCase();
    if (!cleanRef || cleanRef === 'UNDEFINED' || cleanRef === 'NULL') {
      setComplaint(null);
      setParentIssue(null);
      setSearched(true);
      return;
    }

    setLoading(true);
    setSearched(true);
    setComplaint(null);
    setParentIssue(null);
    setShowReopenForm(false);
    setReopenReason('');

    try {
      // Check if user entered a Parent Issue reference directly (e.g. CC-ISSUE-1001)
      if (cleanRef.startsWith('CC-ISSUE-')) {
        let foundParent = null;
        if (isSupabaseConfigured && supabase) {
          const { data: pData } = await supabase
            .from('parent_issues')
            .select('*')
            .eq('issue_code', cleanRef)
            .maybeSingle();
          if (pData) foundParent = pData;
        }
        if (!foundParent) {
          const parents = getParentIssues();
          foundParent = parents.find(
            p => (p.issue_number || p.issue_code || '').toUpperCase() === cleanRef
          );
        }
        if (foundParent) {
          const issueRef = foundParent.issue_number || foundParent.issue_code;
          const supporters = foundParent.supports_count ?? foundParent.supporters_count ?? 1;
          setParentIssue({ ...foundParent, issue_number: issueRef, supports_count: supporters });
          setComplaint({
            complaint_number: issueRef,
            title: foundParent.title,
            description: foundParent.description || foundParent.admin_notes || 'Aggregated community civic issue.',
            category: foundParent.category,
            department: foundParent.department,
            status: foundParent.status,
            location_name: foundParent.location_name,
            latitude: foundParent.latitude,
            longitude: foundParent.longitude,
            created_at: foundParent.created_at,
            admin_remarks: foundParent.admin_notes || "Aggregated parent issue under Shivamogga Municipal Corporation monitoring.",
            is_parent_issue: true,
            supports_count: supporters,
            history: [
              {
                new_status: foundParent.status,
                remarks: `Parent grievance active. ${supporters} citizens have endorsed this issue.`,
                updated_at: foundParent.created_at
              }
            ]
          });
          setLoading(false);
          return;
        }
      }

      if (isSupabaseConfigured && supabase) {
        let record = null;
        const { data, error } = await supabase
          .from('complaints')
          .select('*, complaint_status_history(*)')
          .eq('complaint_number', cleanRef)
          .single();

        if (data && !error) {
          record = data;
        } else {
          // Fallback to secure public RPC if unauthenticated RLS blocked direct select
          const { data: rpcData, error: rpcError } = await supabase
            .rpc('track_complaint_by_reference', { lookup_ref: cleanRef });
          if (!rpcError && rpcData && rpcData.length > 0) {
            record = rpcData[0];
          }
        }
        setComplaint(record);

        // Check if complaint has a parent issue
        if (record && record.parent_issue_id) {
          const parents = getParentIssues();
          const match = parents.find(p => p.issue_number === record.parent_issue_id);
          if (match) setParentIssue(match);
        }
      } else {
        const found = findComplaintByReferenceLocal(cleanRef);
        setComplaint(found || null);

        if (found && found.parent_issue_id) {
          const parents = getParentIssues();
          const match = parents.find(p => p.issue_number === found.parent_issue_id);
          if (match) setParentIssue(match);
        }
      }
    } catch (err) {
      console.error("Search error:", err);
      setComplaint(null);
    } finally {
      setLoading(false);
    }
  };

  const handleEndorseParent = () => {
    if (!parentIssue) return;
    const userId = user?.id || (user?.email ? `citizen-${user.email.replace(/[^a-zA-Z0-9]/g, '_')}` : "demo-citizen-id-1");
    const targetId = parentIssue.issue_number || parentIssue.issue_code || parentIssue.id;
    const res = supportParentIssue(targetId, userId);
    setHasSupported(true);
    setParentIssue(prev => ({
      ...prev,
      supports_count: res.supports_count ?? res.count ?? prev.supports_count
    }));
  };

  const handleVerificationAction = async (action) => {
    if (!complaint || verifying) return;
    if (action === 'reopened' && !reopenReason.trim()) {
      toastError(language === 'kn' ? 'ದಯವಿಟ್ಟು ಮರು-ತೆರೆಯಲು ಕಾರಣವನ್ನು ನಮೂದಿಸಿ.' : 'Please provide a reason to reopen this complaint.');
      return;
    }
    setVerifying(true);
    try {
      const updated = await verifyComplaintResolution({
        complaint,
        action,
        reason: reopenReason,
        evidenceUrl: reopenEvidence,
        citizenId: user?.id
      });
      setComplaint(prev => ({ ...prev, ...updated }));
      setShowReopenForm(false);
      setReopenReason('');
      setReopenEvidence(null);
      success(
        action === 'confirmed'
          ? (language === 'kn' ? 'ಪರಿಹಾರವನ್ನು ಯಶಸ್ವಿಯಾಗಿ ದೃಢೀಕರಿಸಲಾಗಿದೆ!' : 'Resolution confirmed! Thank you for verifying.')
          : (language === 'kn' ? 'ದೂರನ್ನು ಮರು-ತೆರೆಯಲಾಗಿದೆ ಮತ್ತು ಅಧಿಕಾರಿಗಳಿಗೆ ತಿಳಿಸಲಾಗಿದೆ.' : 'Complaint reopened and escalated to the municipal officer.')
      );
    } catch (err) {
      toastError(err.message || 'Verification failed.');
    } finally {
      setVerifying(false);
    }
  };

  const getStatusBadge = (status) => {
    switch (status) {
      case 'Resolved':
        return (
          <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-bold bg-emerald-100 text-emerald-800 border border-emerald-300">
            <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600" />
            {language === 'kn' ? 'ಪರಿಹರಿಸಲಾಗಿದೆ' : 'Resolved'}
          </span>
        );
      case 'In Progress':
        return (
          <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-bold bg-blue-100 text-gov-navy border border-blue-300">
            <Clock className="w-3.5 h-3.5 text-blue-600" />
            {language === 'kn' ? 'ಪ್ರಗತಿಯಲ್ಲಿದೆ' : 'In Progress'}
          </span>
        );
      default:
        return (
          <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-bold bg-amber-100 text-amber-800 border border-amber-300">
            <Clock className="w-3.5 h-3.5 text-amber-600" />
            {language === 'kn' ? 'ಪರಿಶೀಲನೆಯಲ್ಲಿದೆ' : 'Pending Review'}
          </span>
        );
    }
  };

  return (
    <div className="max-w-4xl mx-auto px-4 sm:px-6 lg:px-8 py-10 space-y-8">
      <div>
        <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-blue-50 border border-blue-200 text-gov-navy text-xs font-semibold mb-3">
          <Search className="w-3.5 h-3.5 text-gov-red" />
          <span>{language === 'kn' ? 'ದೂರು ಟ್ರ್ಯಾಕಿಂಗ್ ವ್ಯವಸ್ಥೆ' : 'Official Grievance Tracking Engine'}</span>
        </div>
        <h1 className="text-3xl font-extrabold text-gov-navy tracking-tight">
          {language === 'kn' ? 'ದೂರಿನ ನೈಜ ಸ್ಥಿತಿ ಪರಿಶೀಲನೆ' : 'Track Complaint Status'}
        </h1>
        <p className="text-sm text-gray-600 mt-1">
          {language === 'kn'
            ? 'ನಿಮ್ಮ ವಿಶಿಷ್ಟ ದೂರು ಸಂಖ್ಯೆಯನ್ನು ನಮೂದಿಸಿ (ಉದಾ. CC-SHIV-2026-1001 ಅಥವಾ ಪೇರೆಂಟ್ ಐಡಿ CC-ISSUE-1001).'
            : 'Enter your complaint reference number or parent issue ID to inspect live field actions and SLA progress.'}
        </p>
      </div>

      {/* Search Input Bar */}
      <form 
        onSubmit={(e) => {
          e.preventDefault();
          handleSearch();
        }}
        className="flex gap-2 p-2 bg-white rounded-2xl shadow-md border border-gray-200"
      >
        <div className="flex items-center pl-3 text-gray-400">
          <Search className="w-5 h-5 text-gov-navy" />
        </div>
        <input
          type="text"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="e.g. CC-SHIV-2026-1001 or CC-ISSUE-1001"
          className="flex-1 bg-transparent px-3 py-2.5 text-sm text-gov-navy focus:outline-none placeholder:text-gray-400 font-mono font-medium"
        />
        <button
          type="submit"
          disabled={loading}
          className="px-6 py-2.5 rounded-xl bg-gov-navy hover:bg-gov-navy-light text-white font-bold text-xs shadow transition flex items-center gap-2 border border-karnataka-gold/30"
        >
          {loading ? 'Searching...' : (language === 'kn' ? 'ಹುಡುಕಿ' : 'Search Ticket')}
        </button>
      </form>

      {/* Suggested Quick Reference Examples */}
      <div className="flex flex-wrap items-center gap-2 text-xs text-gray-500">
        <span>{language === 'kn' ? 'ಮಾದರಿ ಟಿಕೆಟ್‌ಗಳು:' : 'Try sample tickets:'}</span>
        {['CC-SHIV-2026-1001', 'CC-SHIV-2026-1002', 'CC-SHIV-2026-1003', 'CC-ISSUE-1001'].map((ref) => (
          <button
            key={ref}
            type="button"
            onClick={() => {
              setQuery(ref);
              handleSearch(ref);
            }}
            className="px-2.5 py-1 rounded-lg bg-gray-100 hover:bg-gray-200 text-gov-navy font-mono font-semibold transition"
          >
            {ref}
          </button>
        ))}
      </div>

      {/* Complaint Search Results */}
      {loading ? (
        <div className="bg-white rounded-3xl p-12 text-center border border-gray-200 shadow-sm">
          <div className="w-10 h-10 border-4 border-gov-navy border-t-karnataka-gold rounded-full animate-spin mx-auto mb-3"></div>
          <p className="text-sm font-semibold text-gray-700">
            {language === 'kn' ? 'ಮಹಾನಗರ ಪಾಲಿಕೆ ದಾಖಲೆಗಳನ್ನು ಪರಿಶೀಲಿಸಲಾಗುತ್ತಿದೆ...' : 'Retrieving official municipal grievance records...'}
          </p>
        </div>
      ) : complaint ? (
        <div className="bg-white rounded-3xl border border-gray-200 shadow-xl overflow-hidden space-y-6 pb-8 animate-in fade-in duration-200">
          
          {/* Top Banner with Karnataka styling */}
          <div className="bg-gradient-to-r from-gov-navy via-gov-navy-light to-gov-navy p-6 sm:p-8 text-white flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b-2 border-karnataka-gold">
            <div>
              <span className="text-[11px] font-mono text-karnataka-gold tracking-wider uppercase font-bold">
                {complaint.is_parent_issue ? 'AGGREGATED PARENT GRIEVANCE' : 'OFFICIAL REFERENCE NUMBER'}
              </span>
              <h2 className="text-2xl sm:text-3xl font-mono font-black tracking-wide text-white">
                {complaint.complaint_number}
              </h2>
              <p className="text-xs text-gray-300 mt-1 flex items-center gap-1.5">
                <Calendar className="w-3.5 h-3.5 text-karnataka-gold" />
                Submitted on {new Date(complaint.created_at).toLocaleDateString('en-IN', {
                  day: 'numeric',
                  month: 'short',
                  year: 'numeric',
                  hour: '2-digit',
                  minute: '2-digit'
                })}
              </p>
            </div>
            <div>
              {getStatusBadge(complaint.status)}
              <div className="mt-3 flex justify-end">
                <button
                  onClick={() => generateComplaintPDF(complaint)}
                  className="px-3.5 py-1.5 rounded-xl bg-karnataka-gold text-gov-navy font-black text-xs shadow-md transition flex items-center gap-1.5 hover:brightness-110"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>Download PDF Receipt</span>
                </button>
              </div>
            </div>
          </div>

          <div className="px-6 sm:px-8 space-y-6">
            
            {/* Associated Parent Issue Banner if linked */}
            {parentIssue && (
              <div className="bg-gradient-to-r from-amber-50 to-orange-50 border border-amber-300 rounded-2xl p-4 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3">
                <div className="flex items-start gap-3">
                  <div className="w-8 h-8 rounded-xl bg-gov-red text-white flex items-center justify-center shrink-0">
                    <Layers className="w-4 h-4" />
                  </div>
                  <div>
                    <span className="text-[10px] font-extrabold text-amber-900 uppercase tracking-wider">
                      Linked to Parent Civic Issue
                    </span>
                    <div className="font-mono text-sm font-black text-gov-navy">
                      #{parentIssue.issue_number} &bull; {parentIssue.title}
                    </div>
                    <p className="text-xs text-gray-600 mt-0.5">
                      {parentIssue.supports_count || 1} citizens have reported or endorsed this civic issue in this neighborhood.
                    </p>
                  </div>
                </div>

                {!hasSupported && (
                  <button
                    onClick={handleEndorseParent}
                    className="px-3.5 py-1.5 bg-gov-navy hover:bg-gov-navy-light text-white text-xs font-bold rounded-xl transition flex items-center gap-1.5 shrink-0 shadow-xs"
                  >
                    <ThumbsUp className="w-3.5 h-3.5 text-karnataka-gold" />
                    <span>Endorse Issue</span>
                  </button>
                )}
              </div>
            )}

            {/* Status Progress Bar Visual */}
            <div className="bg-gray-50 p-5 rounded-2xl border border-gray-200">
              <h4 className="text-xs font-bold text-gray-700 uppercase tracking-wider mb-4">
                Resolution Lifecycle
              </h4>

              <div className="grid grid-cols-3 gap-2 relative">
                {/* Step 1: Pending */}
                <div className="text-center space-y-1.5">
                  <div className={`w-8 h-8 rounded-full mx-auto flex items-center justify-center font-bold text-xs ${
                    ['Pending', 'In Progress', 'Resolved'].includes(complaint.status)
                      ? 'bg-emerald-600 text-white'
                      : 'bg-gray-200 text-gray-500'
                  }`}>
                    1
                  </div>
                  <p className="text-xs font-bold text-gray-800">Submitted</p>
                  <p className="text-[10px] text-gray-500">Ticket Acknowledged</p>
                </div>

                {/* Step 2: In Progress */}
                <div className="text-center space-y-1.5">
                  <div className={`w-8 h-8 rounded-full mx-auto flex items-center justify-center font-bold text-xs ${
                    ['In Progress', 'Resolved'].includes(complaint.status)
                      ? 'bg-gov-navy text-white'
                      : 'bg-gray-200 text-gray-500'
                  }`}>
                    2
                  </div>
                  <p className="text-xs font-bold text-gray-800">Under Action</p>
                  <p className="text-[10px] text-gray-500">Field Crew Deployed</p>
                </div>

                {/* Step 3: Resolved */}
                <div className="text-center space-y-1.5">
                  <div className={`w-8 h-8 rounded-full mx-auto flex items-center justify-center font-bold text-xs ${
                    complaint.status === 'Resolved'
                      ? 'bg-emerald-600 text-white'
                      : 'bg-gray-200 text-gray-500'
                  }`}>
                    3
                  </div>
                  <p className="text-xs font-bold text-gray-800">Resolved</p>
                  <p className="text-[10px] text-gray-500">Inspected & Closed</p>
                </div>
              </div>
            </div>

            {/* Grid details */}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
              {/* Left Column: Complaint Details */}
              <div className="space-y-4">
                <div>
                  <div className="flex items-center gap-2">
                    <span className="text-[11px] font-bold text-gov-navy bg-blue-50 px-2.5 py-0.5 rounded-full border border-blue-200">
                      {complaint.category}
                    </span>
                    {complaint.department && (
                      <span className="text-[11px] font-bold text-gray-700 bg-gray-100 px-2.5 py-0.5 rounded-full">
                        {complaint.department}
                      </span>
                    )}
                  </div>

                  <h3 className="text-lg font-bold text-gov-navy mt-2">
                    {complaint.title}
                  </h3>
                  <p className="text-xs text-gray-600 mt-2 leading-relaxed whitespace-pre-line">
                    {complaint.description}
                  </p>
                </div>

                {/* Location */}
                <div className="bg-gray-50 p-3.5 rounded-xl border border-gray-200 text-xs space-y-1">
                  <div className="flex items-center gap-1.5 text-gray-800 font-semibold">
                    <MapPin className="w-4 h-4 text-gov-red shrink-0" />
                    <span>{complaint.location_name}</span>
                  </div>
                  {complaint.latitude && (
                    <div className="pl-5 text-gray-500 flex items-center gap-2">
                      <span>GPS: {complaint.latitude}° N, {complaint.longitude}° E</span>
                      <a
                        href={`https://www.google.com/maps?q=${complaint.latitude},${complaint.longitude}`}
                        target="_blank"
                        rel="noreferrer"
                        className="text-gov-red font-bold hover:underline inline-flex items-center gap-0.5"
                      >
                        <span>Open Map</span>
                        <ExternalLink className="w-3 h-3" />
                      </a>
                    </div>
                  )}
                </div>

                {/* AI telemetry */}
                {complaint.ai_predicted_category && (
                  <div className="bg-blue-50/70 p-3.5 rounded-xl border border-blue-200 text-xs space-y-1">
                    <div className="font-bold text-gov-navy flex items-center justify-between">
                      <span className="flex items-center gap-1.5">
                        <Sparkles className="w-3.5 h-3.5 text-karnataka-gold" />
                        <span>AI Visual Classification</span>
                      </span>
                      {typeof complaint.ai_confidence === 'number' && (
                        <span className="text-gov-navy font-mono">
                          {Math.round(complaint.ai_confidence * 100)}% match
                        </span>
                      )}
                    </div>
                    <p className="text-[11px] text-gray-600">
                      Evaluated as <strong>{complaint.ai_predicted_category}</strong> with pretrained CLIP neural model.
                    </p>
                  </div>
                )}
              </div>

              {/* Right Column: Uploaded Image & Admin Remarks */}
              <div className="space-y-4">
                {complaint.image_url ? (
                  <div>
                    <h4 className="text-xs font-bold text-gray-700 uppercase tracking-wider mb-2">
                      Grievance Photograph
                    </h4>
                    <img
                      src={complaint.image_url}
                      alt="Complaint proof"
                      className="w-full h-52 object-cover rounded-2xl border border-gray-200 shadow-sm"
                    />
                  </div>
                ) : (
                  <div className="h-44 bg-gray-50 rounded-2xl border border-dashed border-gray-200 flex items-center justify-center text-xs text-gray-400">
                    No photograph attached
                  </div>
                )}

                {/* Administrative Remarks */}
                <div className="bg-amber-50/70 border border-amber-200 rounded-2xl p-4 space-y-1.5">
                  <div className="flex items-center gap-1.5 text-xs font-bold text-amber-900">
                    <ShieldCheck className="w-4 h-4 text-amber-700" />
                    <span>Official Municipal Action & Remarks</span>
                  </div>
                  <p className="text-xs text-amber-950 font-medium leading-relaxed">
                    {complaint.admin_remarks || "Awaiting field officer inspection by Shivamogga Municipal Corporation."}
                  </p>
                </div>
              </div>
            </div>

            {/* Citizen Resolution Verification (Feature 2) */}
            {complaint.status === 'Resolved' && !complaint.is_parent_issue && (
              <div className="bg-emerald-50/70 border border-emerald-200 rounded-2xl p-4 sm:p-5 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h4 className="text-xs font-extrabold text-emerald-900 uppercase tracking-wider">
                      {language === 'kn' ? 'ನಾಗರಿಕ ಪರಿಹಾರ ದೃಢೀಕರಣ' : 'Citizen Resolution Verification'}
                    </h4>
                    <p className="text-xs text-emerald-800 mt-0.5">
                      {complaint.resolution_status === 'confirmed'
                        ? (language === 'kn' ? 'ನಾಗರಿಕರು ಈ ಪರಿಹಾರವನ್ನು ದೃಢೀಕರಿಸಿದ್ದಾರೆ.' : 'Citizen has confirmed that this issue is resolved.')
                        : (language === 'kn' ? 'ಅಧಿಕಾರಿಗಳು ಈ ದೂರನ್ನು ಪರಿಹರಿಸಿದ್ದಾರೆ. ದಯವಿಟ್ಟು ಪರಿಶೀಲಿಸಿ ದೃಢೀಕರಿಸಿ.' : 'Officer marked this complaint Resolved. Please inspect and confirm or reopen if unresolved.')}
                    </p>
                  </div>
                  <span className={`text-[11px] font-bold px-2.5 py-1 rounded-full border ${
                    complaint.resolution_status === 'confirmed'
                      ? 'bg-emerald-600 text-white border-emerald-700'
                      : 'bg-white text-emerald-900 border-emerald-300'
                  }`}>
                    {complaint.resolution_status === 'confirmed'
                      ? (language === 'kn' ? 'ದೃಢೀಕರಿಸಲಾಗಿದೆ' : 'Citizen Confirmed')
                      : (language === 'kn' ? 'ದೃಢೀಕರಣ ಬಾಕಿ' : 'Officer Marked Resolved')}
                  </span>
                </div>

                {complaint.completion_evidence && (
                  <div>
                    <span className="text-[10px] font-bold uppercase text-emerald-800 block mb-1">
                      {language === 'kn' ? 'ಪರಿಹಾರದ ಪುರಾವೆ' : 'Officer Resolution Evidence'}
                    </span>
                    <img
                      src={complaint.completion_evidence}
                      alt="Resolution evidence"
                      className="w-full max-h-48 object-cover rounded-xl border border-emerald-200"
                    />
                  </div>
                )}

                {user && (!complaint.citizen_id || user.id === complaint.citizen_id) && complaint.resolution_status !== 'confirmed' && (
                  <div className="space-y-3 pt-1">
                    <div className="flex flex-wrap gap-2">
                      <button
                        type="button"
                        disabled={verifying}
                        onClick={() => handleVerificationAction('confirmed')}
                        className="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold transition disabled:opacity-50"
                      >
                        {verifying ? 'Saving...' : (language === 'kn' ? 'ಪರಿಹಾರ ದೃಢೀಕರಿಸಿ' : 'Confirm Resolution')}
                      </button>
                      <button
                        type="button"
                        disabled={verifying}
                        onClick={() => setShowReopenForm(!showReopenForm)}
                        className="px-4 py-2 rounded-xl bg-white hover:bg-rose-50 text-rose-700 border border-rose-300 text-xs font-bold transition disabled:opacity-50"
                      >
                        {language === 'kn' ? 'ದೂರು ಮರು-ತೆರೆಯಿರಿ' : 'Reopen Complaint'}
                      </button>
                    </div>

                    {showReopenForm && (
                      <div className="bg-white p-3.5 rounded-xl border border-rose-200 space-y-2.5">
                        <label className="block text-[11px] font-bold text-gray-800">
                          {language === 'kn' ? 'ಮರು-ತೆರೆಯಲು ಕಾರಣ (ಕಡ್ಡಾಯ) *' : 'Reason for reopening (required) *'}
                        </label>
                        <textarea
                          rows={2}
                          value={reopenReason}
                          onChange={(e) => setReopenReason(e.target.value)}
                          placeholder={language === 'kn' ? 'ಸಮಸ್ಯೆ ಇನ್ನೂ ಬಗೆಹರಿಯದಿರುವುದನ್ನು ವಿವರಿಸಿ...' : 'Describe why the issue is still unresolved...'}
                          className="w-full px-3 py-2 rounded-lg border border-gray-300 text-xs focus:outline-none focus:ring-2 focus:ring-rose-500"
                        />
                        <div className="flex items-center justify-between gap-2">
                          <input
                            type="file"
                            accept="image/jpeg,image/png,image/webp"
                            onChange={(e) => {
                              const f = e.target.files?.[0];
                              if (!f) return;
                              const reader = new FileReader();
                              reader.onload = (ev) => setReopenEvidence(ev.target.result);
                              reader.readAsDataURL(f);
                            }}
                            className="text-[11px] text-gray-600"
                          />
                          <button
                            type="button"
                            disabled={verifying || !reopenReason.trim()}
                            onClick={() => handleVerificationAction('reopened')}
                            className="px-4 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-xs font-bold disabled:opacity-50"
                          >
                            {language === 'kn' ? 'ಮರು-ತೆರೆಯಲು ಸಲ್ಲಿಸಿ' : 'Submit Reopen'}
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}

            {/* Audit History Timeline */}
            <div className="pt-4 border-t border-gray-100">
              <h4 className="text-xs font-bold text-gray-700 uppercase tracking-wider mb-3">
                Action & Status Log
              </h4>

              <div className="space-y-3">
                {(complaint.history || complaint.complaint_status_history || []).map((h, i) => (
                  <div key={i} className="flex items-start gap-3 text-xs bg-gray-50 p-3 rounded-xl border border-gray-200">
                    <div className="w-2 h-2 rounded-full bg-gov-red mt-1.5"></div>
                    <div className="flex-1">
                      <div className="flex items-center justify-between">
                        <span className="font-bold text-gray-800">Status: {h.new_status}</span>
                        <span className="text-[10px] text-gray-400 font-medium">
                          {new Date(h.updated_at || h.created_at || Date.now()).toLocaleString('en-IN')}
                        </span>
                      </div>
                      <p className="text-gray-600 mt-0.5">{h.remarks}</p>
                    </div>
                  </div>
                ))}
              </div>
            </div>

          </div>

        </div>
      ) : searched ? (
        <div className="bg-white rounded-3xl p-12 text-center border border-gray-200 shadow-sm space-y-3">
          <div className="w-12 h-12 rounded-full bg-rose-50 text-rose-500 mx-auto flex items-center justify-center font-bold text-xl">
            !
          </div>
          <h3 className="text-lg font-bold text-gray-800">
            {language === 'kn' ? 'ಯಾವುದೇ ದೂರು ದಾಖಲೆ ಕಂಡುಬಂದಿಲ್ಲ' : 'No Grievance Record Found'}
          </h3>
          <p className="text-xs text-gray-500 max-w-md mx-auto">
            {language === 'kn'
              ? `ದೂರು ಸಂಖ್ಯೆ "${query}" ಗೆ ಸಂಬಂಧಿಸಿದ ಯಾವುದೇ ದಾಖಲೆ ಸಿಗಲಿಲ್ಲ. ದಯವಿಟ್ಟು ಸಂಖ್ಯೆಯನ್ನು ಪರಿಶೀಲಿಸಿ.`
              : `We couldn't find any complaint matching reference "${query}". Please check the ID or contact the CMC helpline.`}
          </p>
        </div>
      ) : null}
    </div>
  );
};
export default TrackComplaintPage;
