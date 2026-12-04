import { useEffect, useState } from 'react';
import { FileBadge, X, FileText, AlertTriangle, ShieldCheck, ShieldAlert, Loader2 } from 'lucide-react';
import { api, type DocumentVerification } from '@/services/api';
import { shortHash } from '@/services/utils';

interface DocumentViewerModalProps {
  viewingDoc: any | null;
  activePatient: any | null;
  onClose: () => void;
}

export default function DocumentViewerModal({ viewingDoc, activePatient, onClose }: DocumentViewerModalProps) {
  const [check, setCheck] = useState<DocumentVerification | null>(null);
  const [checking, setChecking] = useState(false);
  const [checkError, setCheckError] = useState<string | null>(null);

  const patientKey = activePatient?.upid || activePatient?._id || activePatient?.id;
  const docId = viewingDoc?._id;

  // Load the file itself only now that it is being viewed.
  const [fileUrl, setFileUrl] = useState<string | null>(viewingDoc?.url || null);
  const [fileLoading, setFileLoading] = useState(false);
  useEffect(() => {
    if (viewingDoc?.url) {
      setFileUrl(viewingDoc.url);
      return;
    }
    setFileUrl(null);
    if (!patientKey || !docId) return;
    let objectUrl: string | null = null;
    let cancelled = false;
    setFileLoading(true);
    api
      .getDocumentFile(patientKey, docId)
      .then((blob) => {
        if (cancelled || !blob) return;
        objectUrl = URL.createObjectURL(blob);
        setFileUrl(objectUrl);
      })
      .catch((e) => console.error('Failed to load document file:', e))
      .finally(() => !cancelled && setFileLoading(false));
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [patientKey, docId, viewingDoc?.url]);

  // Ask the server to re-hash the stored file and compare it with the hash on the ledger.
  useEffect(() => {
    setCheck(null);
    setCheckError(null);
    if (!patientKey || !docId) return;
    setChecking(true);
    api
      .verifyDocument(patientKey, docId)
      .then(setCheck)
      .catch((e) => setCheckError(e instanceof Error ? e.message : 'Verification failed'))
      .finally(() => setChecking(false));
  }, [patientKey, docId]);

  if (!viewingDoc) return null;

  return (
    <div className="fixed inset-0 z-[100] flex items-center justify-center p-4 bg-ink-900/60 backdrop-blur-sm animate-fade-in">
      <div className="w-full max-w-4xl bg-white rounded-3xl overflow-hidden shadow-2xl flex flex-col max-h-[90vh]">
        <div className="flex items-center justify-between px-6 py-4 border-b border-beige-200 bg-beige-50">
          <div className="flex items-center gap-3">
            <FileBadge className="w-5 h-5 text-terracotta-500" strokeWidth={1.5} />
            <div>
              <h3 className="font-serif text-lg text-ink-900 leading-tight">{viewingDoc.name}</h3>
              <p className="text-xs text-ink-500">{viewingDoc.type}</p>
            </div>
          </div>
          <div className="flex items-center gap-3">
            {checking && (
              <span className="flex items-center gap-1.5 text-xs text-ink-500">
                <Loader2 className="w-3.5 h-3.5 animate-spin" /> Verifying integrity…
              </span>
            )}
            {check && (
              <span
                title={`Stored: ${check.storedHash}\nRecomputed: ${check.recomputedHash ?? 'n/a'}\nLedger: ${check.ledgerHash ?? 'not on ledger'}`}
                className={`flex items-center gap-1.5 text-xs px-2.5 py-1 rounded-full font-medium border ${
                  check.verified
                    ? 'bg-sage-50 text-sage-600 border-sage-200'
                    : 'bg-red-50 text-red-600 border-red-100'
                }`}
              >
                {check.verified ? <ShieldCheck className="w-3.5 h-3.5" /> : <ShieldAlert className="w-3.5 h-3.5" />}
                {check.verified
                  ? `SHA-256 verified${check.ledgerBlock ? ` · ledger block #${check.ledgerBlock}` : ''}`
                  : check.fileIntact === false
                  ? 'File altered since upload'
                  : 'Not verifiable'}
              </span>
            )}
            {checkError && <span className="text-xs text-ink-400">{checkError}</span>}
          <button 
            onClick={onClose}
            className="p-2 rounded-xl hover:bg-beige-200 text-ink-500 transition-colors"
          >
            <X className="w-5 h-5" />
          </button>
          </div>
        </div>
        {check && (
          <div className="px-6 py-2 border-b border-beige-200 bg-white font-mono text-[11px] text-ink-500 break-all">
            SHA-256 {shortHash(check.storedHash, 18, 12)}
          </div>
        )}
        
        <div className="flex-1 bg-beige-100/50 p-6 overflow-auto flex items-center justify-center min-h-[400px]">
          {fileLoading ? (
            <div className="text-center text-ink-400">
              <Loader2 className="w-10 h-10 mx-auto mb-3 animate-spin" strokeWidth={1.5} />
              <p className="text-sm">Loading document…</p>
            </div>
          ) : fileUrl ? (
            viewingDoc.name.toLowerCase().endsWith('.pdf') ? (
              <iframe 
                src={fileUrl} 
                className="w-full h-[600px] rounded-xl border border-beige-200 shadow-sm bg-white" 
                title={viewingDoc.name} 
              />
            ) : viewingDoc.name.toLowerCase().match(/\.(jpeg|jpg|gif|png)$/) ? (
              <img 
                src={fileUrl} 
                alt={viewingDoc.name} 
                className="max-w-full max-h-[600px] rounded-xl shadow-sm object-contain" 
              />
            ) : (
              <div className="text-center text-ink-500">
                <FileText className="w-16 h-16 mx-auto mb-4 opacity-50" strokeWidth={1} />
                <p>Preview not available for this file type.</p>
                <a href={fileUrl} download={viewingDoc.name} target="_blank" rel="noreferrer" className="text-terracotta-500 hover:underline mt-2 inline-block">Download File</a>
              </div>
            )
          ) : (
            <div className="text-center text-ink-400">
              <AlertTriangle className="w-16 h-16 mx-auto mb-4 opacity-30" strokeWidth={1} />
              <p>Document source file not found.</p>
              <p className="text-sm mt-1">This document was uploaded before the file storage feature was enabled.</p>
              <p className="text-xs mt-3 font-mono">{viewingDoc.hash}</p>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
