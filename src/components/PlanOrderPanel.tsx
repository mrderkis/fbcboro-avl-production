'use client';

/**
 * Right-side info panel for /monitor2 (and anywhere else the operator wants
 * a condensed view of the current PCO plan).
 *
 *   - Lists every plan item in order, grouped by header
 *   - Songs render in white with the assigned leader(s) called out underneath —
 *     a duet lists both people, each with their own role
 *   - Non-song items render dim/secondary
 *   - Both the plan order and the song assignments refresh live via the
 *     `pco:sync` socket event, so a reordered/retitled plan reaches the screen
 *     on the next sync without anyone touching the browser
 *
 * The server render seeds the first paint; every update after that arrives over
 * the socket.
 */

import { useEffect, useState } from 'react';
import type { PcoPlanItem, SongAssignment } from '@/lib/pco';
import { songLeadersOf } from '@/lib/songLeaders';

interface Props {
  initialPlanItems:       PcoPlanItem[];
  initialSongAssignments: SongAssignment[];
}

function leaderForSong(
  title: string,
  assignments: SongAssignment[],
): SongAssignment | null {
  const norm = title.trim().toLowerCase();
  for (const sa of assignments) {
    if (sa.song.trim().toLowerCase() === norm) return sa;
  }
  return null;
}

export function PlanOrderPanel({ initialPlanItems, initialSongAssignments }: Props) {
  const [songs, setSongs] = useState<SongAssignment[]>(initialSongAssignments);
  const [planItems, setPlanItems] = useState<PcoPlanItem[]>(initialPlanItems);

  useEffect(() => {
    let cleanup: (() => void) | undefined;
    (async () => {
      const { io } = await import('socket.io-client');
      const socket = io({ path: '/api/socket' });
      socket.on('pco:sync', (payload: {
        songAssignments?: SongAssignment[];
        planItems?: PcoPlanItem[];
      }) => {
        if (Array.isArray(payload?.songAssignments)) setSongs(payload.songAssignments);
        // An empty array is a legitimate "no plan loaded", but it is also what a
        // failed fetch yields — keep the current order rather than blanking the
        // panel mid-service over a transient PCO error.
        if (Array.isArray(payload?.planItems) && payload.planItems.length > 0) {
          setPlanItems(payload.planItems);
        }
      });
      // A console-names push switched which plan's names are on the consoles.
      socket.on('plan:display', (payload: { planItems?: PcoPlanItem[] }) => {
        if (Array.isArray(payload?.planItems) && payload.planItems.length > 0) setPlanItems(payload.planItems);
      });
      cleanup = () => socket.disconnect();
    })();
    return () => cleanup?.();
  }, []);

  return (
    <div
      style={{
        width:                 '100%',
        height:                '100%',
        padding:               '22px 22px 22px 26px',
        background:            'linear-gradient(180deg, rgba(15,23,50,0.92) 0%, rgba(10,16,36,0.94) 100%)',
        backdropFilter:        'blur(20px)',
        WebkitBackdropFilter:  'blur(20px)',
        border:                '1px solid rgba(0,212,255,0.22)',
        borderLeft:            '4px solid rgba(0,212,255,0.55)',
        borderRadius:           16,
        boxShadow:             '0 4px 32px rgba(0,0,0,0.5), inset 0 1px 0 rgba(255,255,255,0.04)',
        color:                 '#fff',
        display:               'flex',
        flexDirection:         'column',
        overflow:              'hidden',
      }}
    >
      <div style={{
        fontSize:      18,
        fontWeight:    800,
        color:         '#00D4FF',
        letterSpacing: '0.16em',
        textTransform: 'uppercase',
        marginBottom:   16,
        paddingBottom:  12,
        borderBottom:  '1px solid rgba(0,212,255,0.18)',
      }}>
        Plan Order
      </div>

      <div style={{
        flex:           1,
        overflowY:     'auto',
        display:       'flex',
        flexDirection: 'column',
        gap:            10,
        paddingRight:   4,
      }}>
        {planItems.length === 0 && (
          <div style={{ fontSize: 16, color: 'rgba(255,255,255,0.35)', fontStyle: 'italic' }}>
            No plan loaded
          </div>
        )}

        {planItems.map(item => {
          if (item.itemType === 'header') {
            return (
              <div
                key={item.id}
                style={{
                  fontSize:      13,
                  color:         'rgba(0,212,255,0.85)',
                  fontWeight:    800,
                  letterSpacing: '0.18em',
                  textTransform: 'uppercase',
                  marginTop:      14,
                  paddingBottom:  6,
                  borderBottom:  '1px solid rgba(255,255,255,0.10)',
                }}
              >
                {item.title || 'Section'}
              </div>
            );
          }

          const isSong = item.itemType === 'song';
          const leader = isSong ? leaderForSong(item.title, songs) : null;

          return (
            <div key={item.id} style={{ display: 'flex', flexDirection: 'column', lineHeight: 1.25 }}>
              <div style={{
                fontSize:      isSong ? 21 : 18,
                fontWeight:    isSong ? 800 : 500,
                color:         isSong ? '#ffffff' : 'rgba(255,255,255,0.65)',
                whiteSpace:   'nowrap',
                overflow:     'hidden',
                textOverflow: 'ellipsis',
                textShadow:    isSong ? '0 1px 6px rgba(0,0,0,0.6)' : undefined,
              }}>
                {item.title || '(untitled)'}
              </div>
              {leader && songLeadersOf(leader).map((l, i) => (
                <div
                  key={`${l.name}-${i}`}
                  style={{
                    fontSize:     15,
                    color:        'rgba(0,212,255,0.85)',
                    fontFamily:  'ui-monospace, monospace',
                    marginTop:    i === 0 ? 3 : 1,
                    whiteSpace:  'nowrap',
                    overflow:    'hidden',
                    textOverflow:'ellipsis',
                    fontWeight:   600,
                  }}
                >
                  → {l.name}
                  {l.role && (
                    <span style={{ color: 'rgba(255,255,255,0.40)', marginLeft: 6 }}>
                      · {l.role}
                    </span>
                  )}
                </div>
              ))}
              {/* Additional Seating runs the same song with its own leader. */}
              {leader?.additionalSeating && (
                <div style={{
                  fontSize:     13,
                  color:        'rgba(251,191,36,0.75)',
                  fontFamily:  'ui-monospace, monospace',
                  marginTop:    1,
                  whiteSpace:  'nowrap',
                  overflow:    'hidden',
                  textOverflow:'ellipsis',
                  fontWeight:   600,
                  paddingLeft:  14,
                }}>
                  AS · {leader.additionalSeating.leader}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
