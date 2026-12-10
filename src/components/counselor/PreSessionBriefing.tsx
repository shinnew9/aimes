import React, { useState } from 'react';
import { ClipboardList, ChevronDown, ChevronUp, AlertTriangle, History } from 'lucide-react';
import {
  SimulatedPatient,
  SessionMemory,
  concernsOf,
  lifeStageOf,
  languageBackgroundOf,
  LANGUAGE_BACKGROUND_LABELS
} from '../../types/SimulatedPatient';

// Pre-pilot feedback 1.2B: clinicians started every session blind, with no idea
// who the client was or what they wanted, and felt 20 minutes was too short to
// build that from scratch. 1.1B: for a returning patient, the summary of earlier
// sessions was only visible on the patient list, so once the chat opened the
// patient remembered last time and the counselor did not.
//
// This card is what an intake form and the counselor's own notes would give
// them. It deliberately leaves out the roleplay internals (trust level, habits,
// communication style): those are what the counselor is meant to discover.

interface PreSessionBriefingProps {
  patient: SimulatedPatient;
  memories: SessionMemory[];
}

const titleCase = (slug: string): string =>
  slug.split('-').map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');

const CULTURE_LABELS: Record<string, string> = {
  'latino-hispanic': 'Latino/Hispanic',
  'african-american': 'African American',
  'asian-american': 'Asian American',
  'white-american': 'White American',
  'native-american': 'Native American',
  'middle-eastern': 'Middle Eastern',
  'east-asian': 'East Asian',
  'south-asian': 'South Asian'
};

const RAPPORT_STYLES: Record<SessionMemory['rapportLevel'], string> = {
  low: 'bg-red-50 text-red-700 border-red-200',
  medium: 'bg-amber-50 text-amber-700 border-amber-200',
  high: 'bg-green-50 text-green-700 border-green-200'
};

const formatDate = (date: Date): string =>
  date instanceof Date && !isNaN(date.getTime()) ? date.toLocaleDateString() : '';

const ListField: React.FC<{ label: string; items: string[] }> = ({ label, items }) =>
  items.length ? (
    <div>
      <p className="text-xs font-semibold text-gray-700 uppercase tracking-wide">{label}</p>
      <ul className="text-sm text-gray-700 mt-1 space-y-0.5">
        {items.map((item, i) => <li key={i}>&#8226; {item}</li>)}
      </ul>
    </div>
  ) : null;

export const PreSessionBriefing: React.FC<PreSessionBriefingProps> = ({ patient, memories }) => {
  const [open, setOpen] = useState(true);
  const concerns = concernsOf(patient);
  const latest = memories[memories.length - 1];
  const earlier = memories.slice(0, -1);
  const hasRisk = memories.some(m => m.riskFlags.length > 0);

  return (
    <div className="border border-indigo-200 bg-white rounded-lg shadow-sm overflow-hidden">
      <button
        onClick={() => setOpen(o => !o)}
        className="w-full flex items-center justify-between px-4 py-3 bg-indigo-50 border-b border-indigo-200 text-left"
        aria-expanded={open}
      >
        <span className="flex items-center gap-2">
          <ClipboardList className="w-4 h-4 text-indigo-700" />
          <span className="font-semibold text-indigo-900">
            {latest ? `Before you begin: session ${memories.length + 1} with ${patient.name}` : `Before you begin: intake for ${patient.name}`}
          </span>
          {hasRisk && (
            <span className="text-xs px-2 py-0.5 rounded-full bg-red-100 text-red-700 border border-red-200 flex items-center gap-1">
              <AlertTriangle className="w-3 h-3" /> Risk noted
            </span>
          )}
        </span>
        {open ? <ChevronUp className="w-4 h-4 text-indigo-700" /> : <ChevronDown className="w-4 h-4 text-indigo-700" />}
      </button>

      {open && (
        <div className="p-4 space-y-5">
          {/* Intake: who the client is and why they came. */}
          <div className="space-y-3">
            <div className="grid gap-x-6 gap-y-1 text-sm sm:grid-cols-2">
              <p><span className="text-gray-500">Client:</span> <span className="text-gray-900">{patient.name}, {patient.age}, {patient.gender}</span></p>
              <p><span className="text-gray-500">Life stage:</span> <span className="text-gray-900">{titleCase(lifeStageOf(patient))}</span></p>
              <p><span className="text-gray-500">Cultural background:</span> <span className="text-gray-900">{CULTURE_LABELS[patient.culturalBackground] ?? titleCase(patient.culturalBackground)}</span></p>
              <p><span className="text-gray-500">Languages:</span> <span className="text-gray-900">{LANGUAGE_BACKGROUND_LABELS[languageBackgroundOf(patient)]}</span></p>
              <p>
                <span className="text-gray-500">Reason for visit:</span>{' '}
                <span className="text-gray-900">
                  {titleCase(concerns[0])}
                  {concerns.length > 1 && <span className="text-gray-600"> (also: {concerns.slice(1).map(titleCase).join(', ')})</span>}
                </span>
              </p>
            </div>
            {/* Patients saved before these fields existed simply skip the lines. */}
            {patient.referralSource && (
              <p className="text-sm"><span className="text-gray-500">How they came in:</span> <span className="text-gray-900">{patient.referralSource}</span></p>
            )}
            <ListField label="What they hope to work on" items={patient.sessionGoals.slice(0, 3)} />
            {/* Only a specific note; the generic one-liner said nothing. */}
            {patient.intakeNotes && (
              <div>
                <p className="text-xs font-semibold text-gray-700 uppercase tracking-wide">Intake notes</p>
                <p className="text-sm text-gray-700 mt-1">{patient.intakeNotes}</p>
              </div>
            )}
          </div>

          {/* Returning patient: the counselor's notes from last time. */}
          {latest && (
            <div className="border-t border-gray-200 pt-4 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <p className="text-sm font-semibold text-gray-900 flex items-center gap-1.5">
                  <History className="w-4 h-4 text-gray-600" />
                  Last session{formatDate(latest.generatedAt) && <span className="font-normal text-gray-500"> &middot; {formatDate(latest.generatedAt)}</span>}
                </p>
                <span className={`text-xs px-2 py-0.5 rounded-full border ${RAPPORT_STYLES[latest.rapportLevel]}`}>
                  {titleCase(latest.rapportLevel)} rapport
                </span>
              </div>
              <p className="text-sm text-gray-900 font-medium">{latest.headline}</p>

              {latest.riskFlags.length > 0 && (
                <div className="bg-red-50 border border-red-200 rounded-lg p-3">
                  <p className="text-sm font-semibold text-red-800 flex items-center gap-1.5 mb-1">
                    <AlertTriangle className="w-4 h-4" /> Risk indicators from last time — check in on these
                  </p>
                  <ul className="text-sm text-red-700 space-y-0.5">
                    {latest.riskFlags.map((flag, i) => <li key={i}>&#8226; {flag}</li>)}
                  </ul>
                </div>
              )}

              <div className="grid gap-4 md:grid-cols-2">
                <ListField label="Discussed" items={latest.presentingConcerns} />
                <ListField label="They shared for the first time" items={latest.keyDisclosures} />
                <ListField label="Agreed next steps" items={latest.counselorCommitments} />
                <ListField label="Left unresolved" items={latest.unresolvedThreads} />
                <ListField label="Cultural factors that mattered" items={latest.culturalNotes} />
                {latest.emotionalState && <ListField label="How they left" items={[latest.emotionalState]} />}
              </div>

              {earlier.length > 0 && (
                <div>
                  <p className="text-xs font-semibold text-gray-700 uppercase tracking-wide">Earlier sessions</p>
                  <ul className="text-sm text-gray-700 mt-1 space-y-0.5">
                    {earlier.map((m, i) => (
                      <li key={m.sessionId || i}>
                        &#8226; Session {i + 1}{formatDate(m.generatedAt) && ` (${formatDate(m.generatedAt)})`}: {m.headline}
                        {m.riskFlags.length > 0 && <span className="text-red-700"> — risk noted</span>}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
