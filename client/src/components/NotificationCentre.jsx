import React, { useState, useEffect, useCallback, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { Bell, Check, CheckCheck, AlertTriangle, Clock, ShieldAlert, Info } from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { useLanguage } from '../context/LanguageContext';
import { useToast } from '../context/ToastContext';
import {
  supabase,
  isSupabaseConfigured,
  fetchNotificationsFromSupabase,
  getLocalNotifications,
  markNotificationAsRead,
  markAllNotificationsAsRead,
  evaluateAndDispatchSlaAlerts,
  getAllComplaintsForAdmin,
  getComplaintsForCitizen,
  fetchComplaintsFromSupabase,
  parseWardNumber
} from '../services/supabase';

export default function NotificationCentre() {
  const { user } = useAuth();
  const { language } = useLanguage();
  const { info } = useToast();
  const navigate = useNavigate();

  const [open, setOpen] = useState(false);
  const [notifications, setNotifications] = useState([]);
  const [loading, setLoading] = useState(false);
  const containerRef = useRef(null);

  const filterForRecipient = useCallback((list) => {
    if (!user) return [];
    const userWard = parseWardNumber(user.ward_number || user.ward_num);
    return (list || []).filter((n) => {
      if (user.role === 'admin') return true;
      if (user.role === 'councillor' || user.role === 'representative') {
        if (n.receiver_user_id && n.receiver_user_id === user.id) return true;
        if (n.receiver_role === 'councillor') {
          return userWard === null || n.target_ward === null || Number(n.target_ward) === userWard;
        }
        return false;
      }
      // Citizen: strict recipient isolation
      return n.receiver_user_id === user.id || (!n.receiver_user_id && n.receiver_role === 'citizen');
    });
  }, [user]);

  const loadNotifications = useCallback(async () => {
    if (!user) {
      setNotifications([]);
      return;
    }
    setLoading(true);
    try {
      // Evaluate SLA alerts on open complaints
      if (isSupabaseConfigured) {
        const complaints = await fetchComplaintsFromSupabase({
          role: user.role,
          userId: user.id,
          wardNumber: user.ward_number || user.ward_num
        }).catch(() => []);
        await evaluateAndDispatchSlaAlerts(complaints);

        const remote = await fetchNotificationsFromSupabase({
          userId: user.id,
          role: user.role,
          wardNumber: user.ward_number || user.ward_num,
          limit: 30
        });
        const local = filterForRecipient(getLocalNotifications());
        const merged = [...remote, ...local].sort(
          (a, b) => (Date.parse(b.created_at || '') || 0) - (Date.parse(a.created_at || '') || 0)
        );
        setNotifications(merged.slice(0, 30));
      } else {
        const localComplaints =
          user.role === 'citizen'
            ? getComplaintsForCitizen(user.id, user.email)
            : getAllComplaintsForAdmin();
        await evaluateAndDispatchSlaAlerts(localComplaints);
        const local = filterForRecipient(getLocalNotifications());
        setNotifications(local.slice(0, 30));
      }
    } finally {
      setLoading(false);
    }
  }, [user, filterForRecipient]);

  const filterRef = useRef(filterForRecipient);
  const languageRef = useRef(language);
  const infoRef = useRef(info);
  filterRef.current = filterForRecipient;
  languageRef.current = language;
  infoRef.current = info;

  useEffect(() => {
    loadNotifications();
    const interval = setInterval(loadNotifications, 60000);

    let channel = null;
    if (isSupabaseConfigured && supabase && user?.id && typeof supabase.channel === 'function') {
      try {
        const uniqueName = `notif-live-${user.id}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        channel = supabase
          .channel(uniqueName)
          .on(
            'postgres_changes',
            { event: 'INSERT', schema: 'public', table: 'notification_history' },
            (payload) => {
              const incoming = payload?.new;
              if (!incoming) return;
              const relevant = filterRef.current([incoming]);
              if (relevant.length > 0) {
                setNotifications((prev) => [incoming, ...prev.filter((p) => p.id !== incoming.id)].slice(0, 30));
                const toastTitle = languageRef.current === 'kn' && incoming.title_kn ? incoming.title_kn : incoming.title;
                infoRef.current(toastTitle);
              }
            }
          )
          .subscribe();
      } catch (rtErr) {
        console.warn('NotificationCentre realtime subscription skipped:', rtErr?.message || rtErr);
      }
    }

    return () => {
      clearInterval(interval);
      if (channel) {
        try {
          supabase.removeChannel(channel);
        } catch { /* ignore */ }
      }
    };
  }, [loadNotifications, user?.id]);

  useEffect(() => {
    const handleClickOutside = (e) => {
      if (containerRef.current && !containerRef.current.contains(e.target)) {
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  if (!user) return null;

  const unreadCount = notifications.filter((n) => !n.is_read).length;

  const handleNotificationClick = async (notif) => {
    if (!notif.is_read) {
      await markNotificationAsRead(notif.id);
      setNotifications((prev) =>
        prev.map((n) => (n.id === notif.id ? { ...n, is_read: true } : n))
      );
    }
    setOpen(false);
    if (notif.route_url) {
      navigate(notif.route_url);
    }
  };

  const handleMarkAllRead = async () => {
    const unreadIds = notifications.filter((n) => !n.is_read).map((n) => n.id);
    if (unreadIds.length === 0) return;
    await markAllNotificationsAsRead(unreadIds);
    setNotifications((prev) => prev.map((n) => ({ ...n, is_read: true })));
  };

  const getTypeIcon = (type) => {
    switch (type) {
      case 'sla_overdue':
      case 'reopened':
        return <ShieldAlert className="w-4 h-4 text-rose-600 shrink-0" />;
      case 'sla_warning':
        return <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />;
      case 'acknowledgement':
      case 'verified':
        return <Check className="w-4 h-4 text-emerald-600 shrink-0" />;
      default:
        return <Info className="w-4 h-4 text-blue-600 shrink-0" />;
    }
  };

  return (
    <div className="relative" ref={containerRef}>
      <button
        type="button"
        onClick={() => {
          const next = !open;
          setOpen(next);
          if (next) loadNotifications();
        }}
        className="relative p-2 rounded-xl border border-gray-200 bg-gray-50 hover:bg-gray-100 text-gov-navy transition"
        aria-label={language === 'kn' ? 'ಅಧಿಸೂಚನೆ ಕೇಂದ್ರ' : 'Open Notification Centre'}
      >
        <Bell className="w-4 h-4" />
        {unreadCount > 0 && (
          <span className="absolute -top-1 -right-1 min-w-[18px] h-[18px] px-1 rounded-full bg-rose-600 text-white text-[10px] font-bold flex items-center justify-center">
            {unreadCount > 9 ? '9+' : unreadCount}
          </span>
        )}
      </button>

      {open && (
        <div className="absolute right-0 mt-2 w-80 sm:w-96 bg-white rounded-2xl shadow-xl border border-gray-200 z-50 overflow-hidden">
          <div className="px-4 py-3 bg-gov-navy text-white flex items-center justify-between">
            <div className="flex items-center gap-2">
              <Bell className="w-4 h-4 text-karnataka-gold" />
              <span className="text-xs font-bold">
                {language === 'kn' ? 'ಅಧಿಸೂಚನೆ ಕೇಂದ್ರ (SLA & ದೂರುಗಳು)' : 'Notification Centre'}
              </span>
            </div>
            {unreadCount > 0 && (
              <button
                type="button"
                onClick={handleMarkAllRead}
                className="text-[11px] font-semibold text-karnataka-gold hover:underline flex items-center gap-1"
              >
                <CheckCheck className="w-3.5 h-3.5" />
                <span>{language === 'kn' ? 'ಎಲ್ಲಾ ಓದಿದೆ' : 'Mark all read'}</span>
              </button>
            )}
          </div>

          <div className="max-h-80 overflow-y-auto divide-y divide-gray-100">
            {loading && notifications.length === 0 ? (
              <div className="p-6 text-center text-xs text-gray-500">
                <Clock className="w-5 h-5 mx-auto mb-1 text-gray-400 animate-spin" />
                <span>{language === 'kn' ? 'ಲೋಡ್ ಆಗುತ್ತಿದೆ...' : 'Loading alerts...'}</span>
              </div>
            ) : notifications.length === 0 ? (
              <div className="p-6 text-center text-xs text-gray-500">
                {language === 'kn' ? 'ಯಾವುದೇ ಹೊಸ ಅಧಿಸೂಚನೆಗಳಿಲ್ಲ.' : 'No notifications or SLA alerts yet.'}
              </div>
            ) : (
              notifications.map((n) => (
                <button
                  key={n.id}
                  type="button"
                  onClick={() => handleNotificationClick(n)}
                  className={`w-full text-left px-4 py-3 hover:bg-gray-50 transition flex items-start gap-2.5 ${
                    !n.is_read ? 'bg-amber-50/50' : 'bg-white'
                  }`}
                >
                  <div className="mt-0.5">{getTypeIcon(n.notification_type)}</div>
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center justify-between gap-2">
                      <p className="text-xs font-bold text-gov-navy truncate">
                        {language === 'kn' && n.title_kn ? n.title_kn : n.title}
                      </p>
                      {!n.is_read && (
                        <span className="w-2 h-2 rounded-full bg-rose-600 shrink-0" />
                      )}
                    </div>
                    <p className="text-[11px] text-gray-600 line-clamp-2 mt-0.5">
                      {language === 'kn' && n.message_kn ? n.message_kn : n.message}
                    </p>
                    <span className="text-[10px] text-gray-400 mt-1 block">
                      {new Date(n.created_at).toLocaleString('en-IN')}
                    </span>
                  </div>
                </button>
              ))
            )}
          </div>
        </div>
      )}
    </div>
  );
}
