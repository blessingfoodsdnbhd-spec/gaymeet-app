import React from 'react';
import {
  View,
  Text,
  TextInput,
  Pressable,
  FlatList,
  ActivityIndicator,
  Platform,
  StyleSheet,
  Alert,
  Modal,
  Animated,
} from 'react-native';
import { KeyboardAvoidingView } from 'react-native-keyboard-controller';
import { Image as ExpoImage } from 'expo-image';
import * as ImagePicker from 'expo-image-picker';
import { SafeAreaView } from 'react-native-safe-area-context';
import { ChevronLeft, Crown, Lock, Share2, Bell, BellOff, UserPlus, KeyRound, Trash2, Settings } from 'lucide-react-native';
import { nativeActionSheet } from '../../../modules/native-sheet';
import { deferOpen } from '../../utils/deferOpen';
import { useTranslation } from 'react-i18next';
import { useNavigation, useRoute, type RouteProp } from '@react-navigation/native';
import { useQuery, useQueryClient, useMutation } from '@tanstack/react-query';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';

import { useTheme } from '../../theme/ThemeProvider';
import { Avatar } from '../../components/Avatar';
import { ChatComposer } from '../../components/ChatComposer';
import { SwipeToReply } from '../../components/SwipeToReply';
import { Sheet } from '../../components/Sheet';
import { PhotoConfirmModal } from '../../components/PhotoConfirmModal';
import { PhotoViewer } from '../../components/PhotoViewer';
import { VoicePlayButton } from '../../components/VoicePlayButton';
import { UpgradePremiumSheet } from '../../components/UpgradePremiumSheet';
import { openSheetAfterKeyboardDismiss } from '../../utils/keyboardSheet';
import { useAuth } from '../../store/auth';
import {
  getRecentWorldChat,
  sendWorldChat,
  sendWorldChatPhoto,
  sendWorldChatVoice,
  reportWorldChat,
  deleteWorldChatMessage,
  editWorldChatMessage,
  getChatRoom,
  translateWorldChatMessage,
  enterRoom,
  markRoomRead,
  setRoomNotifications,
  leaveRoomMembership,
  deleteChatRoom,
  type WorldChatMessage,
  type PlazaRosterUser,
} from '../../api/worldChat';
import { getFollowing } from '../../api/me';
import { useTranslatePrefs, resolveTarget } from '../../store/translatePrefs';
import { useRoomNotifPrefs } from '../../store/roomNotifPrefs';
import { useKeptRooms } from '../../store/keptRooms';
import { uploadFile } from '../../api/upload';
import { blockUser, type ReportReason } from '../../api/safety';
import { openConversation, uploadChatVoice } from '../../api/chats';
import { toggleFollow } from '../../api/follows';
import { on as wsOn, emit as wsEmit, connect as wsConnect } from '../../api/ws';
import { shortTime } from '../../utils/time';
import { DateDivider } from '../../components/chat/DateDivider';
import { shouldShowDateDivider } from '../../utils/chatDate';
import { countryCodeToFlag } from '../../utils/countryFlag';
import { nativePlaceholder } from '../../utils/worldChatRooms';
import { OnlineAvatarStrip } from './OnlineAvatarStrip';
import { NameWithBadge } from '../../components/NameWithBadge';
import { tierColor, tierEmoji } from '../../utils/plazaIdentity';
import type { RootStackParamList } from '../../navigation/types';
import { useBubbleMaxWidth } from '../../utils/responsive';

type Nav = NativeStackNavigationProp<RootStackParamList>;
const BODY_MAX = 500;
const PAGE_SIZE = 50; // matches getRecentWorldChat's default limit
const MAX_SYS_MSGS = 6; // cap mIRC-style join/leave lines kept in the feed
// Reasons offered when reporting a Plaza message — a focused subset of the
// app-wide ReportReason set (api/safety), reusing the same report.reasons.* i18n.
const REPORT_REASONS: ReportReason[] = ['harassment', 'spam', 'inappropriate_photos', 'other'];

function idxFor(id: string) {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0;
  return h % 10;
}

type Cache = { messages: WorldChatMessage[] };
type Rt = RouteProp<RootStackParamList, 'WorldChatRoom'>;

// Per-message auto-translate state. 'same' = already in the target language
// (no line shown); 'error' = failed/over-quota (silently hidden).
type TransEntry = { status: 'loading' | 'done' | 'same' | 'error'; text?: string };

/**
 * 世界聊天室 / World Chat — a real-time public room. Reframes Meyou as a
 * community app (Apple 4.3(b)) and ships the UGC moderation Apple 1.2 requires:
 * report + block (long-press), admin delete/ban (backend), and real
 * names/avatars (no anonymous identities).
 */
export function WorldChatScreen({
  embedded = false,
  roomId: roomIdProp,
  roomTitle: roomTitleProp,
}: { embedded?: boolean; roomId?: string; roomTitle?: string } = {}) {
  const theme = useTheme();
  const { t, i18n } = useTranslation();
  const nav = useNavigation<Nav>();
  const route = useRoute<Rt>();
  const qc = useQueryClient();
  const me = useAuth((s) => s.user);
  const myId = String((me as any)?.id ?? (me as any)?._id ?? '');

  // Embedded mode (inside the 广场 tab controller) drives the room from props
  // and is remounted by key when the user switches rooms; a pushed single-room
  // view reads its route params once. Props win over route so the same screen
  // serves both. Default room is the World Lobby.
  const [activeRoom] = React.useState<{ id: string; title: string }>(() => ({
    id: roomIdProp ?? route.params?.roomId ?? 'world',
    title: roomTitleProp ?? route.params?.title ?? t('worldChat.title'),
  }));
  const roomId = activeRoom.id;
  const roomTitle = activeRoom.title;
  // A 24-hex id is a custom (user-created) room; everything else is global/country.
  const isCustom = /^[a-f0-9]{24}$/i.test(roomId);
  const KEY = React.useMemo(() => ['worldChat', 'recent', roomId], [roomId]);

  // Custom (user-created) rooms carry a title, member/online counts, privacy and
  // creator privileges — fetched here; country rooms skip this.
  const roomQ = useQuery({
    queryKey: ['worldChat', 'room', roomId],
    queryFn: () => getChatRoom(roomId),
    enabled: isCustom,
    staleTime: 10_000,
    select: (d) => d.room,
  });
  const room = roomQ.data;
  const headerTitle = room?.title ?? roomTitle;
  const isCreator = !!room?.isCreator;
  const creatorId = room?.creator?.id ?? null;
  const closed = room?.status === 'closed';

  // Who I follow — lifts followed users toward the front of the v3.1.8 avatar
  // strip. Lazy/cached; failure just means no follow-priority (non-blocking).
  const followingQ = useQuery({
    queryKey: ['users', 'following', myId],
    queryFn: () => getFollowing(myId),
    enabled: !!myId,
    staleTime: 60_000,
  });
  const followedIds = React.useMemo(
    () => new Set((followingQ.data ?? []).map((f) => f._id)),
    [followingQ.data],
  );

  // v3.1.10 — the old roster sheet (RoomOnlineSidebar) is GONE; "see who's online"
  // is the avatar strip + the OnlineUsersList screen. Owner room actions are now
  // header icons → full-screen Screens / native Alert (no RN Modal/Sheet, no OS
  // share sheet — kills the Android touch bugs once and for all).

  // 🔗 / ➕ → full-screen InviteRoom (QR + link + copy + external app deep-links).
  // Replaces the OS Share sheet.
  const openInvite = React.useCallback(() => {
    nav.navigate('InviteRoom', { roomId, roomTitle: headerTitle });
  }, [nav, roomId, headerTitle]);

  // 🗑️ → native Alert (OS window, never an RN Modal). Confirm → hard-delete →
  // pop back to the room list.
  const onDeleteRoom = React.useCallback(() => {
    Alert.alert(
      t('worldChat.rooms.deleteConfirmTitle'),
      t('worldChat.rooms.deleteConfirmBody'),
      [
        { text: t('common.cancel'), style: 'cancel' },
        {
          text: t('worldChat.rooms.deleteCta'),
          style: 'destructive',
          onPress: async () => {
            try {
              await deleteChatRoom(roomId, true);
              qc.invalidateQueries({ queryKey: ['worldChat', 'rooms'] });
              qc.invalidateQueries({ queryKey: ['worldChat', 'myRooms'] });
              explicitLeaveRef.current = true; // skip mark-read on unmount
              nav.goBack();
            } catch (e: any) {
              Alert.alert(t('worldChat.rooms.createFailed'), e?.response?.data?.error ?? '');
            }
          },
        },
      ],
    );
  }, [nav, roomId, qc, t]);

  // Tapping a user (roster row OR an in-chat avatar) opens a NATIVE action sheet:
  // 查看资料 / 添加好友 / 发私信. v3.1.6 relocates the old header 👤+ "add friend"
  // here (add-friend = follow). Skips self.
  //
  // IMPORTANT: present the sheet IMMEDIATELY — never await a network call before
  // showing it. The earlier version awaited /is-following to decide whether to
  // offer 添加好友, but on a cold Render dyno that GET can take tens of seconds,
  // so the sheet appeared to never open. The follow is a toggle (idempotent on the
  // backend); we read the returned state to toast the right message. deferOpen()
  // pushes the present past the tap/gesture frame (Android-15 fly-up guard).
  const openRosterUser = React.useCallback(
    (userId: string) => {
      const targetId = String(userId ?? '');
      if (!targetId || targetId === myId) return;
      deferOpen(async () => {
        const viewProfile = t('worldChat.viewProfile');
        const addFriend = t('worldChat.addFriend');
        const dm = t('worldChat.dm');
        const cancel = t('common.cancel');
        const options = [viewProfile, addFriend, dm, cancel];
        const i = await nativeActionSheet({ options, cancelIndex: options.length - 1 });
        if (i < 0) return;
        const picked = options[i];
        if (picked === viewProfile) {
          nav.navigate('UserDetail', { userId: targetId });
        } else if (picked === addFriend) {
          try {
            const { following } = await toggleFollow(targetId);
            Alert.alert(following ? t('worldChat.friendAdded') : t('worldChat.friendRemoved'));
          } catch {
            Alert.alert(t('worldChat.actionFailed'));
          }
        } else if (picked === dm) {
          try {
            const res = await openConversation(targetId);
            qc.invalidateQueries({ queryKey: ['chats', 'list'] });
            nav.navigate('ChatDetail', { chatId: res.matchId });
          } catch (e: any) {
            if (e?.response?.status === 402) nav.navigate('Premium');
            else Alert.alert(t('worldChat.actionFailed'), e?.response?.data?.error ?? '');
          }
        }
      });
    },
    [myId, nav, t, qc],
  );

  // Per-room notification mute. Reactive read so the bell icon flips live. The
  // local store drives the icon instantly; for custom rooms we also persist the
  // membership flag server-side so the push fan-out (Build 102 §C) honors it.
  const notifMuted = useRoomNotifPrefs((s) => !!s.muted[roomId]);
  const syncMute = React.useCallback(
    (muted: boolean) => {
      useRoomNotifPrefs.getState().setMuted(roomId, muted);
      if (isCustom) {
        setRoomNotifications(roomId, !muted).catch(() => {});
        qc.invalidateQueries({ queryKey: ['worldChat', 'joinedRooms'] });
      }
    },
    [roomId, isCustom, qc],
  );
  const onToggleNotif = React.useCallback(() => {
    const muted = useRoomNotifPrefs.getState().isMuted(roomId);
    if (muted) {
      Alert.alert(t('worldChat.notif.enableTitle'), t('worldChat.notif.enableBody'), [
        { text: t('common.cancel'), style: 'cancel' },
        { text: t('worldChat.notif.enableAction'), onPress: () => syncMute(false) },
      ]);
    } else {
      Alert.alert(t('worldChat.notif.disableTitle'), t('worldChat.notif.disableBody'), [
        { text: t('common.cancel'), style: 'cancel' },
        { text: t('worldChat.notif.disableAction'), style: 'destructive', onPress: () => syncMute(true) },
      ]);
    }
  }, [roomId, t, syncMute]);

  // ── 我在的房间 membership (Build 102 §B/§C) ─────────────────────────────────
  // Auto-subscribe + mark-read on entry (custom rooms only). The owner is already
  // subscribed at create time; this also advances their unread high-water mark.
  React.useEffect(() => {
    if (!isCustom) return;
    enterRoom(roomId).catch(() => {});
    return () => {
      // Mark read again on leave so the badge clears for next focus.
      markRoomRead(roomId).catch(() => {});
      qc.invalidateQueries({ queryKey: ['worldChat', 'joinedRooms'] });
    };
  }, [roomId, isCustom, qc]);

  // Backing out of a non-owner custom room shows a NATIVE keep/leave/cancel action
  // sheet (Material BottomSheetDialog / iOS action sheet) — a system component, NOT
  // an RN <Modal>, so it cannot hit the Android-15 edge-to-edge fly-up the old
  // RoomExitConfirmSheet did. Triggered from the header arrow / hardware back via
  // beforeRemove. 保留 = keep subscription (silent, marked read on unmount);
  // 离开 = unsubscribe (loud); 取消 = stay. Opened via deferOpen so it presents on
  // the next stable frame, not mid touch/nav-transition.
  //
  // v3.1.4/v3.1.6 fixes:
  //  • Bug 1 — once the user chose 保留, this room is in the local kept set, so we
  //    DON'T re-prompt on every re-entry; back just goes through. (v3.1.6 carries
  //    this onto the v3.1.5 header-unify line, which had branched from main before
  //    v3.1.4 and so never received the kept-set logic.)
  //  • Bug 2 — the iOS swipe-back gesture commits the native transition before
  //    beforeRemove's preventDefault can reliably cancel it, so the sheet ended up
  //    rendering on the LIST screen we'd already popped to. We disable the gesture
  //    whenever the prompt is needed; the header arrow / hardware back dispatch a
  //    discrete POP that preventDefault catches cleanly → the sheet shows ON the
  //    room screen, before any navigation.
  const exitEligible = !embedded && isCustom && !!room && !isCreator;
  const isKept = useKeptRooms((s) => !!s.kept[roomId]);
  const needsExitPrompt = exitEligible && !isKept;
  const explicitLeaveRef = React.useRef(false);
  const exitConfirmedRef = React.useRef(false);
  const exitPendingRef = React.useRef(false); // a sheet is already scheduled/open

  // Bug 2: kill the swipe-back gesture while a prompt is pending so it can't
  // commit the pop out from under preventDefault. Re-enabled once kept.
  React.useEffect(() => {
    if (embedded || !isCustom) return;
    nav.setOptions({ gestureEnabled: !needsExitPrompt });
  }, [nav, embedded, isCustom, needsExitPrompt]);

  React.useEffect(() => {
    if (!exitEligible) return;
    const unsub = nav.addListener('beforeRemove', (e: any) => {
      if (exitConfirmedRef.current) return; // already chose — let the nav through
      // Bug 1: already kept → no prompt, let back through normally.
      if (useKeptRooms.getState().isKept(roomId)) return;
      e.preventDefault();
      if (exitPendingRef.current) return; // a sheet is already scheduled — don't stack
      exitPendingRef.current = true;
      const action = e.data.action;
      deferOpen(async () => {
        const choice = await nativeActionSheet({
          title: t('plaza.exit.title'),
          message: headerTitle ? t('plaza.exit.bodyNamed', { title: headerTitle }) : t('plaza.exit.body'),
          options: [t('plaza.exit.keep'), t('plaza.exit.leave'), t('common.cancel')],
          destructiveIndex: 1,
          cancelIndex: 2,
        });
        exitPendingRef.current = false;
        if (choice === 2 || choice < 0) return; // 取消 / dismissed → stay in room
        if (choice === 1) {
          explicitLeaveRef.current = true; // 离开 → unsubscribe, loud announce, no mark-read
          useKeptRooms.getState().setKept(roomId, false); // 离开 → ask again next time
          leaveRoomMembership(roomId)
            .catch(() => {})
            .finally(() => {
              qc.invalidateQueries({ queryKey: ['worldChat', 'joinedRooms'] });
              qc.invalidateQueries({ queryKey: ['worldChat', 'hot', 5] });
            });
        } else {
          // choice === 0 (保留): remember the keep so we never re-prompt for this room.
          useKeptRooms.getState().setKept(roomId, true);
        }
        exitConfirmedRef.current = true;
        nav.dispatch(action);
      });
    });
    return unsub;
  }, [nav, exitEligible, t, headerTitle, roomId, qc]);

  const [draft, setDraft] = React.useState('');
  const [sending, setSending] = React.useState(false);
  const [online, setOnline] = React.useState<number | null>(null);
  // Full live roster (tier/level/avatar) — drives both @mention autocomplete and
  // the v3.1.8 avatar strip. PlazaRosterUser is a superset of {userId,name}, so
  // the mention consumer keeps working.
  const [rosterUsers, setRosterUsers] = React.useState<PlazaRosterUser[]>([]);
  const [loadingOlder, setLoadingOlder] = React.useState(false);
  // Whether older history might still exist. Without this, onEndReached on a
  // short list fires repeatedly and loadOlder loops → the footer spinner never
  // stops. Set false once a page comes back smaller than the page size.
  const [hasMore, setHasMore] = React.useState(true);
  const [selected, setSelected] = React.useState<WorldChatMessage | null>(null);
  // Two-step report: tapping Report swaps the long-press sheet to a reason list
  // in place (opening a SECOND Modal while this one closes races on iOS).
  const [reportMode, setReportMode] = React.useState(false);
  // Photo send (mirrors ChatDetailScreen's pick → preview → upload flow).
  const [pendingPhoto, setPendingPhoto] = React.useState<string | null>(null);
  const [uploadingPhoto, setUploadingPhoto] = React.useState(false);
  const [viewerPhoto, setViewerPhoto] = React.useState<string | null>(null);
  // Voice send (tap-to-record in the composer).
  const [sendingVoice, setSendingVoice] = React.useState(false);
  // Inline-edit target (swipe-right) + premium upsell reason (free users).
  const [editingMsg, setEditingMsg] = React.useState<WorldChatMessage | null>(null);
  const [upsellReason, setUpsellReason] = React.useState<string | null>(null);
  const isPremium = !!(me as any)?.isPremium;
  // Quoted reply target + transient highlight after jumping to a message.
  const [replyingTo, setReplyingTo] = React.useState<WorldChatMessage | null>(null);
  const [highlightedId, setHighlightedId] = React.useState<string | null>(null);
  const listRef = React.useRef<FlatList<WorldChatMessage>>(null);
  const highlightTimer = React.useRef<ReturnType<typeof setTimeout> | null>(null);

  // ── Auto-translate ──────────────────────────────────────────────────────────
  // Break the country-room language barrier: foreign-language messages get a
  // translated line below the bubble. Lazy + per-row — a Row requests its
  // translation on mount, so the inverted FlatList only translates what's near
  // the viewport. Results cache on the server, so paging back is free.
  const autoTranslate = useTranslatePrefs((s) => s.enabled);
  const targetPref = useTranslatePrefs((s) => s.target);
  const targetLang = resolveTarget(targetPref, i18n.language);
  const [trans, setTrans] = React.useState<Record<string, TransEntry>>({});
  const [collapsed, setCollapsed] = React.useState<Record<string, boolean>>({});
  // Ensures each message is requested at most once per (room, target language).
  const requestedRef = React.useRef<Set<string>>(new Set());

  // Reset translations when the room or target language changes (re-translate
  // into the new language; drop the previous room's cache).
  React.useEffect(() => {
    requestedRef.current = new Set();
    setTrans({});
    setCollapsed({});
  }, [roomId, targetLang, autoTranslate]);

  const requestTranslation = React.useCallback(
    (m: WorldChatMessage) => {
      const id = m.messageId;
      if (requestedRef.current.has(id)) return;
      requestedRef.current.add(id);
      setTrans((p) => ({ ...p, [id]: { status: 'loading' } }));
      translateWorldChatMessage(id, targetLang)
        .then((r) =>
          setTrans((p) => ({
            ...p,
            [id]: r.translated == null ? { status: 'same' } : { status: 'done', text: r.translated },
          })),
        )
        .catch(() => setTrans((p) => ({ ...p, [id]: { status: 'error' } })));
    },
    [targetLang],
  );

  const toggleTranslation = React.useCallback((id: string) => {
    setCollapsed((p) => ({ ...p, [id]: !p[id] }));
  }, []);

  const msgsQ = useQuery({
    queryKey: KEY,
    queryFn: () => getRecentWorldChat(roomId),
    staleTime: 15_000,
    select: (d) => d.messages,
  });
  const messages = msgsQ.data ?? []; // newest-first

  // Tell the server which room we're in (scopes broadcasts + presence to it).
  // `emit` no-ops until the socket is connected, so firing this synchronously
  // on a cold start would drop the join — the user would never actually enter
  // the room (no live messages, "1 在线" presence). Await the connection, then
  // emit, and re-emit on every (re)connect so a dropped/reconnected socket
  // re-joins the right room. Switching in-place just re-runs this for the new
  // room; the server handles leave-prev/join-next + the 🎉/👋 presence lines.
  React.useEffect(() => {
    let cancelled = false;
    let sock: Awaited<ReturnType<typeof wsConnect>> | null = null;
    const rejoin = () => wsEmit('world-chat:join-room', { roomId });
    (async () => {
      const s = await wsConnect();
      if (cancelled) return;
      sock = s;
      rejoin();
      s.on('connect', rejoin);
    })();
    return () => {
      cancelled = true;
      sock?.off('connect', rejoin);
    };
  }, [roomId]);
  // On unmount, fall back to the world room so counts/visibility stay correct.
  // Backing out of a custom room is the silent "keep": mark it read so the
  // 我在的房间 unread badge clears, and leave WITHOUT a "离开了房间" line. An
  // explicit leave (doLeaveRoom / settings onExit) sets explicitLeaveRef → the
  // normal loud announce and no mark-read (you're unsubscribing anyway).
  React.useEffect(
    () => () => {
      const keeping = isCustom && !explicitLeaveRef.current;
      if (keeping) markRoomRead(roomId).catch(() => {});
      wsEmit('world-chat:join-room', { roomId: 'world', silentLeave: keeping });
    },
    [],
  );

  // Lobby mode switches rooms in-place — this component never unmounts, so the
  // per-room transient state must be reset by hand on every roomId change.
  // Without it the previous room's online count lingers and, switching from a
  // busy room (hasMore=true) into a quiet one, the "load older" footer spinner
  // can stay up — the screen looks stuck. (No-op for the pushed single-room
  // view, where roomId is fixed for the screen's lifetime.)
  React.useEffect(() => {
    setOnline(null);
    setHasMore(true);
    setLoadingOlder(false);
    setDraft('');
    setReplyingTo(null);
    setHighlightedId(null);
    setSelected(null);
    setReportMode(false);
  }, [roomId]);

  // mIRC-style join/leave system lines. Synthesize an ephemeral `system`
  // message and prepend it to the feed (capped at MAX_SYS_MSGS so a busy room
  // doesn't drown in them). Never persisted; we skip our own events.
  React.useEffect(() => {
    let cancelled = false;
    let unsubs: Array<() => void> = [];
    (async () => {
      const handle = (kind: 'join' | 'leave') => (p: { roomId: string; userId: string; userName: string }) => {
        if (cancelled || p.roomId !== roomId || p.userId === myId) return;
        const sys: WorldChatMessage = {
          messageId: `sys_${kind}_${p.userId}_${Date.now()}`,
          userId: p.userId,
          displayName: p.userName,
          avatarUrl: null,
          body: '',
          type: 'system',
          system: { kind, name: p.userName },
          createdAt: new Date().toISOString(),
        };
        qc.setQueryData<Cache>(KEY, (prev) => {
          const next = [sys, ...(prev?.messages ?? [])];
          let seen = 0;
          return { messages: next.filter((m) => (m.type === 'system' ? ++seen <= MAX_SYS_MSGS : true)) };
        });
      };
      const uJoin = await wsOn('world-chat:user-joined', handle('join'));
      const uLeft = await wsOn('world-chat:user-left', handle('leave'));
      // §9.2.6 — level-up announcement (shown to everyone present, incl. self).
      const uLevel = await wsOn(
        'world-chat:level-up',
        (p: { roomId: string; userId: string; userName: string; newLevel: number; titleKey?: string | null }) => {
          if (cancelled || p.roomId !== roomId) return;
          const sys: WorldChatMessage = {
            messageId: `sys_lvl_${p.userId}_${p.newLevel}_${Date.now()}`,
            userId: p.userId,
            displayName: p.userName,
            avatarUrl: null,
            body: '',
            type: 'system',
            system: { kind: 'levelup', name: p.userName, level: p.newLevel, titleKey: p.titleKey ?? null },
            createdAt: new Date().toISOString(),
          };
          qc.setQueryData<Cache>(KEY, (prev) => {
            const next = [sys, ...(prev?.messages ?? [])];
            let seen = 0;
            return { messages: next.filter((m) => (m.type === 'system' ? ++seen <= MAX_SYS_MSGS : true)) };
          });
        },
      );
      if (cancelled) { uJoin(); uLeft(); uLevel(); return; }
      unsubs = [uJoin, uLeft, uLevel];
    })();
    return () => {
      cancelled = true;
      unsubs.forEach((u) => u());
    };
  }, [qc, roomId, KEY, myId]);

  // If the initial page came back smaller than the page size, there's no older
  // history to fetch — don't let onEndReached spin.
  React.useEffect(() => {
    if (msgsQ.data && msgsQ.data.length < PAGE_SIZE) setHasMore(false);
  }, [msgsQ.data]);

  // WS: live receive / delete / online-count. wsOn is async (awaits connect),
  // so guard teardown with `cancelled` exactly like ChatDetailScreen.
  React.useEffect(() => {
    let cancelled = false;
    let unsubs: Array<() => void> = [];
    (async () => {
      const uRecv = await wsOn('world-chat:receive', (m) => {
        if (cancelled || (m.roomId && m.roomId !== roomId)) return; // other room
        qc.setQueryData<Cache>(KEY, (prev) => {
          const arr = prev?.messages ?? [];
          if (arr.some((x) => x.messageId === m.messageId)) return prev ?? { messages: arr };
          return { messages: [m, ...arr] };
        });
      });
      const uDel = await wsOn('world-chat:message-deleted', ({ messageId }) => {
        if (cancelled) return;
        qc.setQueryData<Cache>(KEY, (prev) =>
          prev ? { messages: prev.messages.filter((x) => x.messageId !== messageId) } : prev,
        );
      });
      const uEdit = await wsOn('world-chat:message-edited', (p: any) => {
        if (cancelled || !p?.messageId) return;
        qc.setQueryData<Cache>(KEY, (prev) =>
          prev
            ? {
                messages: prev.messages.map((x) =>
                  x.messageId === p.messageId
                    ? { ...x, body: p.body ?? x.body, edited: true, editedAt: p.editedAt ?? null }
                    : x,
                ),
              }
            : prev,
        );
      });
      const uCount = await wsOn('world-chat:online-count', (evt) => {
        // New server sends { roomId, count }; accept the matching room (or a
        // legacy payload with no roomId).
        if (!cancelled && (!evt.roomId || evt.roomId === roomId)) setOnline(evt.count);
      });
      // Room lifecycle (custom rooms only). room-closed is room-scoped; kicked is
      // user-targeted, so confirm it's THIS room.
      const uClosed = await wsOn('world-chat:room-closed', ({ roomId: rid }) => {
        if (!cancelled && rid === roomId) qc.invalidateQueries({ queryKey: ['worldChat', 'room', roomId] });
      });
      const uRoomDel = await wsOn('world-chat:room-deleted', ({ roomId: rid }) => {
        if (cancelled || rid !== roomId) return;
        Alert.alert(t('worldChat.rooms.roomDeleted'));
        nav.goBack();
      });
      const uKicked = await wsOn('world-chat:kicked', ({ roomId: rid }) => {
        if (cancelled || rid !== roomId) return;
        Alert.alert(t('worldChat.rooms.kicked'));
        nav.goBack();
      });
      // Roster — drives @mention autocomplete in the composer. Refreshed on
      // join/leave by the server; we also request it once on entry.
      const uRoster = await wsOn('world-chat:roster', (r: any) => {
        if (cancelled || (r?.roomId && r.roomId !== roomId)) return;
        // The roster carries the authoritative online count — seed the header
        // from it so a number shows even when the passive online-count broadcast
        // raced ahead of our listener. The 'world' lobby never re-broadcasts that
        // count (re-joining it is a backend no-op), which left the header stuck
        // on "—"; request-roster is emitted right after this listener registers,
        // so this fires reliably on entry.
        if (typeof r?.online === 'number') setOnline(r.online);
        setRosterUsers(
          (r?.users || [])
            .map((u: any) => ({
              userId: String(u.userId),
              name: u.name,
              avatarUrl: u.avatarUrl,
              tier: u.tier,
              level: u.level,
            }))
            .filter((u: any) => u.name),
        );
      });
      wsEmit('world-chat:request-roster', { roomId });
      if (cancelled) { uRecv(); uDel(); uEdit(); uCount(); uClosed(); uRoomDel(); uKicked(); uRoster(); return; }
      unsubs = [uRecv, uDel, uEdit, uCount, uClosed, uRoomDel, uKicked, uRoster];
    })();
    return () => {
      cancelled = true;
      unsubs.forEach((u) => u());
    };
  }, [qc, roomId, KEY]);

  const loadOlder = async () => {
    if (loadingOlder || !hasMore || messages.length === 0) return;
    setLoadingOlder(true);
    try {
      const oldest = messages[messages.length - 1];
      const { messages: older } = await getRecentWorldChat(roomId, oldest.messageId, PAGE_SIZE);
      if (older.length < PAGE_SIZE) setHasMore(false); // reached the start
      if (older.length) {
        qc.setQueryData<Cache>(KEY, (prev) => {
          const arr = prev?.messages ?? [];
          const seen = new Set(arr.map((x) => x.messageId));
          return { messages: [...arr, ...older.filter((x) => !seen.has(x.messageId))] };
        });
      }
    } catch {
      // best-effort
    } finally {
      setLoadingOlder(false);
    }
  };

  // Add a just-sent message optimistically; the WS echo dedupes by messageId.
  const insertMessage = (msg: WorldChatMessage) => {
    qc.setQueryData<Cache>(KEY, (prev) => {
      const arr = prev?.messages ?? [];
      if (arr.some((x) => x.messageId === msg.messageId)) return prev ?? { messages: arr };
      return { messages: [msg, ...arr] };
    });
  };

  const sendError = (e: any) => {
    const status = e?.response?.status;
    if (status === 429) Alert.alert(t('worldChat.rateLimited'));
    else if (status === 403) Alert.alert(t('worldChat.banned'));
    else Alert.alert(t('worldChat.sendFailed'), e?.response?.data?.error ?? '');
  };

  // Inline-edit: PATCH the message body. Optimistic cache update; the WS
  // world-chat:message-edited echo re-sets the same fields for everyone.
  const editMut = useMutation({
    mutationFn: ({ messageId, body }: { messageId: string; body: string }) =>
      editWorldChatMessage(messageId, body),
    onSuccess: (m) => {
      qc.setQueryData<Cache>(KEY, (prev) =>
        prev
          ? {
              messages: prev.messages.map((x) =>
                x.messageId === m.messageId
                  ? { ...x, body: m.body, edited: true, editedAt: m.editedAt ?? null }
                  : x,
              ),
            }
          : prev,
      );
    },
    onError: (e: any) => {
      const status = e?.response?.status;
      if (status === 402) Alert.alert(t('chat.message.premiumOnly'));
      else if (status === 410) Alert.alert(t('chat.message.editExpired'));
      else Alert.alert(t('chat.message.editFailed'), e?.response?.data?.error ?? '');
    },
  });

  // Begin inline edit on swipe-right. Own text messages only; premium-gated.
  const onEditSwipe = (msg: WorldChatMessage) => {
    if (msg.userId !== myId || (msg.type && msg.type !== 'text')) return;
    if (!isPremium) {
      setUpsellReason(t('premium.upsell.editMsgReason'));
      return;
    }
    setReplyingTo(null);
    setEditingMsg(msg);
    setDraft(msg.body);
  };

  const onSend = async () => {
    const body = draft.trim();
    // Inline-edit mode: save the edit instead of sending a new message.
    if (editingMsg) {
      const orig = editingMsg;
      setEditingMsg(null);
      setDraft('');
      if (body && body !== orig.body) editMut.mutate({ messageId: orig.messageId, body });
      return;
    }
    if (!body || sending) return;
    const replyMsg = replyingTo;
    setSending(true);
    setDraft('');
    setReplyingTo(null);
    try {
      const msg = await sendWorldChat(body, roomId, replyMsg?.messageId);
      insertMessage(msg);
    } catch (e: any) {
      setDraft(body); // restore so the user doesn't lose their text
      if (replyMsg) setReplyingTo(replyMsg); // restore the quote too
      sendError(e);
    } finally {
      setSending(false);
    }
  };

  // ── Photo send ────────────────────────────────────────────────────────────
  const pickCamera = async () => {
    const perm = await ImagePicker.requestCameraPermissionsAsync();
    if (perm.status !== 'granted') {
      Alert.alert(t('chat.composer.cameraPermTitle'), t('chat.composer.cameraPermBody'));
      return;
    }
    const res = await ImagePicker.launchCameraAsync({
      mediaTypes: ['images'],
      allowsEditing: Platform.OS === 'android',
      quality: 0.85,
    });
    if (res.canceled) return;
    setPendingPhoto(res.assets[0].uri);
  };

  const pickGallery = async () => {
    const perm = await ImagePicker.requestMediaLibraryPermissionsAsync();
    if (perm.status !== 'granted') {
      Alert.alert(t('profile.edit.photoPermTitle'), t('profile.edit.photoPermBody'));
      return;
    }
    const res = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ['images'],
      allowsEditing: Platform.OS === 'android',
      quality: 0.85,
    });
    if (res.canceled) return;
    setPendingPhoto(res.assets[0].uri);
  };

  // Preview-modal Send: upload to B2, then post as a photo message. The modal
  // shows its spinner via `uploadingPhoto` until the round-trip finishes.
  const confirmSendPhoto = async (caption: string) => {
    const uri = pendingPhoto;
    if (!uri || uploadingPhoto) return;
    const replyId = replyingTo?.messageId;
    setUploadingPhoto(true);
    try {
      const url = await uploadFile(uri);
      const msg = await sendWorldChatPhoto(url, caption.trim() || undefined, roomId, replyId);
      insertMessage(msg);
      setPendingPhoto(null);
      setReplyingTo(null);
    } catch (e: any) {
      sendError(e);
    } finally {
      setUploadingPhoto(false);
    }
  };

  // Voice send: upload the recorded clip (reusing the generic voice-upload
  // endpoint), then post it as a voice message. Mirrors confirmSendPhoto.
  const sendVoiceFromUri = async (uri: string, durationMs: number) => {
    if (sendingVoice) return;
    const replyId = replyingTo?.messageId;
    setSendingVoice(true);
    try {
      const { mediaUrl } = await uploadChatVoice(uri);
      const msg = await sendWorldChatVoice(mediaUrl, durationMs, roomId, replyId);
      insertMessage(msg);
      setReplyingTo(null);
    } catch (e: any) {
      sendError(e);
    } finally {
      setSendingVoice(false);
    }
  };

  // Scroll the inverted list to a message and flash it. No-op if it isn't in
  // the currently-loaded window (older history may not be paged in yet).
  const jumpToMessage = React.useCallback(
    (messageId: string) => {
      const idx = messages.findIndex((m) => m.messageId === messageId);
      if (idx < 0) return;
      try {
        listRef.current?.scrollToIndex({ index: idx, viewPosition: 0.5, animated: true });
      } catch {
        // best-effort; onScrollToIndexFailed handles the variable-height case
      }
      setHighlightedId(messageId);
      if (highlightTimer.current) clearTimeout(highlightTimer.current);
      highlightTimer.current = setTimeout(() => setHighlightedId(null), 1800);
    },
    [messages],
  );

  // Deep link from a reply push: jump to the replied message once it's loaded.
  const scrollTarget = route.params?.scrollToMessageId;
  React.useEffect(() => {
    if (!scrollTarget || !messages.length) return;
    const t = setTimeout(() => jumpToMessage(scrollTarget), 300);
    return () => clearTimeout(t);
  }, [scrollTarget, messages.length, jumpToMessage]);

  React.useEffect(() => () => {
    if (highlightTimer.current) clearTimeout(highlightTimer.current);
  }, []);

  const submitReport = async (m: WorldChatMessage, reason: ReportReason) => {
    setSelected(null);
    setReportMode(false);
    try {
      await reportWorldChat(m.messageId, reason);
      Alert.alert(t('worldChat.reportSent'));
    } catch {
      Alert.alert(t('worldChat.actionFailed'));
    }
  };

  const onBlock = (m: WorldChatMessage) => {
    setSelected(null);
    Alert.alert(t('worldChat.blockConfirmTitle'), t('worldChat.blockConfirmBody', { name: m.displayName }), [
      { text: t('common.cancel'), style: 'cancel' },
      {
        text: t('worldChat.block'),
        style: 'destructive',
        onPress: async () => {
          try {
            await blockUser(m.userId);
            // Drop their messages from the feed immediately.
            qc.setQueryData<Cache>(KEY, (prev) =>
              prev ? { messages: prev.messages.filter((x) => x.userId !== m.userId) } : prev,
            );
          } catch {
            Alert.alert(t('worldChat.actionFailed'));
          }
        },
      },
    ]);
  };

  const onDM = async (m: WorldChatMessage) => {
    setSelected(null);
    try {
      const res = await openConversation(m.userId);
      qc.invalidateQueries({ queryKey: ['chats', 'list'] });
      nav.navigate('ChatDetail', { chatId: res.matchId });
    } catch (e: any) {
      if (e?.response?.status === 402) nav.navigate('Premium');
      else Alert.alert(t('worldChat.actionFailed'), e?.response?.data?.error ?? '');
    }
  };

  const onDelete = (m: WorldChatMessage) => {
    setSelected(null);
    Alert.alert(t('worldChat.deleteConfirmTitle'), t('worldChat.deleteConfirmBody'), [
      { text: t('common.cancel'), style: 'cancel' },
      {
        text: t('worldChat.delete'),
        style: 'destructive',
        onPress: async () => {
          // Optimistic removal; the WS broadcast drops it for everyone else.
          qc.setQueryData<Cache>(KEY, (prev) =>
            prev ? { messages: prev.messages.filter((x) => x.messageId !== m.messageId) } : prev,
          );
          try {
            await deleteWorldChatMessage(m.messageId);
          } catch {
            Alert.alert(t('worldChat.actionFailed'));
            qc.invalidateQueries({ queryKey: KEY });
          }
        },
      },
    ]);
  };

  // Message long-press menu via the NATIVE action sheet (Material BottomSheetDialog
  // / iOS action sheet) instead of the RN-Modal <Sheet> — the old Sheet opened over
  // the chat during a long-press gesture and could fly to the top under Android 15
  // edge-to-edge. A native sheet cannot. Own msg → 回复/删除; others → 回复/举报/屏蔽/私信;
  // 举报 chains a second native sheet with the reasons.
  const openMessageMenu = React.useCallback(
    async (m: WorldChatMessage) => {
      // Defer past the long-press gesture frame before presenting the sheet —
      // the native action sheet is already fly-immune (Material BottomSheetDialog,
      // not an RN Modal), but presenting synchronously inside the gesture is the
      // Android-15 edge-to-edge fly-up trigger class, so we mirror deferOpen()
      // (runAfterInteractions + rAF) here too. Belt and suspenders.
      await new Promise<void>((resolve) =>
        // RN 0.88 removed InteractionManager; double rAF is the equivalent
        // (see deferOpen.ts, which this deliberately mirrors).
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      );
      const reply = `💬 ${t('worldChat.reply.label')}`;
      if (m.userId === myId) {
        const i = await nativeActionSheet({
          options: [reply, t('worldChat.delete'), t('common.cancel')],
          destructiveIndex: 1,
          cancelIndex: 2,
        });
        if (i === 0) setReplyingTo(m);
        else if (i === 1) onDelete(m);
        return;
      }
      const i = await nativeActionSheet({
        options: [reply, t('worldChat.report'), t('worldChat.block'), t('worldChat.dm'), t('common.cancel')],
        destructiveIndex: 2,
        cancelIndex: 4,
      });
      if (i === 0) setReplyingTo(m);
      else if (i === 1) {
        const r = await nativeActionSheet({
          title: t('report.subtitle'),
          options: [...REPORT_REASONS.map((x) => t(`report.reasons.${x}`)), t('common.cancel')],
          cancelIndex: REPORT_REASONS.length,
        });
        if (r >= 0 && r < REPORT_REASONS.length) submitReport(m, REPORT_REASONS[r]);
      } else if (i === 2) onBlock(m);
      else if (i === 3) onDM(m);
    },
    [myId, t, onDelete, onBlock, onDM, submitReport],
  );

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: theme.colors.bg }} edges={embedded ? [] : ['top']}>
      {/* Header — hidden when embedded in the 广场 tab (the hub owns the chrome). */}
      {!embedded && (
        <View style={[styles.header, { borderBottomColor: theme.colors.line, flexDirection: 'row', alignItems: 'center' }]}>
          <Pressable onPress={() => nav.goBack()} hitSlop={8} style={{ marginRight: 8 }}>
            <ChevronLeft size={26} color={theme.colors.text} />
          </Pressable>
          <Pressable
            onPress={() => nav.navigate('OnlineUsersList', { roomId, roomTitle: headerTitle })}
            hitSlop={8}
            accessibilityRole="button"
            accessibilityLabel={t('plaza.onlineList')}
            style={{ flex: 1, minWidth: 0, paddingVertical: 4, marginVertical: -4 }}
          >
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 5 }}>
              {isCustom && room?.isPrivate && <Lock size={13} color={theme.colors.muted} />}
              <Text numberOfLines={1} style={{ flexShrink: 1, fontSize: 18, fontWeight: '700', color: theme.colors.text }}>
                {headerTitle}
              </Text>
              {closed && (
                <Text style={{ fontSize: 11, color: theme.colors.muted, fontWeight: '700' }}>· {t('worldChat.rooms.closed')}</Text>
              )}
            </View>
            {/* Green dot drawn as a View, not the 🟢 emoji — Android renders that
                emoji as a tofu box (looked like a ✕). The whole "N 人在线" row is
                tappable (not just the 👥 icon) → opens the online roster. */}
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 5, marginTop: 2 }}>
              <View style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: theme.colors.success }} />
              <Text numberOfLines={1} style={{ flexShrink: 1, fontSize: 12, color: theme.colors.muted }}>
                {isCustom && room
                  ? `${t('worldChat.rooms.memberCount', { n: room.memberCount })} · ${online ?? room.onlineCount}`
                  : t('worldChat.online', { n: online ?? '—' })}
              </Text>
            </View>
          </Pressable>
          {/* Each action is an explicit 40×40 touch box, not a bare icon + hitSlop:
              on Android a Pressable wrapping only a small SVG reports a tiny hit
              area and taps near the screen edge miss (the buttons looked dead).
              A laid-out box hit-tests reliably; the icon stays centered so iOS
              looks the same. marginRight pulls the box's padding back to the edge. */}
          {/* v3.1.10 header: members see 🔔 🔗; the room CREATOR additionally sees
              ➕ (invite) 🔑 (password) 🗑️ (delete). The 👥 roster button is gone —
              "who's online" is the avatar strip + 👁 N → OnlineUsersList. Every
              owner action is a full-screen Screen or a native Alert (NO RN
              Modal/Sheet, NO OS share sheet) → no Android touch bugs. */}
          <View style={{ flexDirection: 'row', alignItems: 'center', marginLeft: 4, marginRight: -6 }}>
            <Pressable onPress={onToggleNotif} hitSlop={8} accessibilityLabel={t('worldChat.notif.toggle')} style={[styles.headerBtn, isCustom && styles.headerBtnCompact]}>
              {notifMuted
                ? <BellOff size={21} color={theme.colors.muted} />
                : <Bell size={21} color={theme.colors.text} />}
            </Pressable>
            <Pressable onPress={openInvite} hitSlop={8} accessibilityLabel={t('worldChat.rooms.share')} style={[styles.headerBtn, isCustom && styles.headerBtnCompact]}>
              <Share2 size={21} color={theme.colors.text} />
            </Pressable>
            {isCreator && (
              <>
                <Pressable onPress={openInvite} hitSlop={8} accessibilityLabel={t('inviteRoom.title')} style={[styles.headerBtn, isCustom && styles.headerBtnCompact]}>
                  <UserPlus size={21} color={theme.colors.text} />
                </Pressable>
                <Pressable onPress={() => nav.navigate('ChangeRoomPassword', { roomId, roomTitle: headerTitle })} hitSlop={8} accessibilityLabel={t('changePassword.title')} style={[styles.headerBtn, isCustom && styles.headerBtnCompact]}>
                  <KeyRound size={20} color={theme.colors.text} />
                </Pressable>
                <Pressable onPress={onDeleteRoom} hitSlop={8} accessibilityLabel={t('worldChat.rooms.deleteCta')} style={[styles.headerBtn, isCustom && styles.headerBtnCompact]}>
                  <Trash2 size={20} color={theme.colors.error} />
                </Pressable>
                <Pressable onPress={() => nav.navigate('EditRoom', { roomId })} hitSlop={8} accessibilityLabel={t('editRoom.title')} style={[styles.headerBtn, isCustom && styles.headerBtnCompact]}>
                  <Settings size={20} color={theme.colors.text} />
                </Pressable>
              </>
            )}
          </View>
        </View>
      )}

      {/* v3.1.8 在线人数 redesign — horizontal avatar strip pinned under the header
          (replaces the old "在线 N 人" → sheet entry point). 👁 N opens the full
          OnlineUsersList screen. A flex child (not absolute) per the vc117 lesson. */}
      {!embedded && (
        <OnlineAvatarStrip
          users={rosterUsers}
          online={online ?? rosterUsers.length}
          myId={myId}
          creatorId={creatorId}
          followedIds={followedIds}
          onPressUser={openRosterUser}
          onViewAll={() => nav.navigate('OnlineUsersList', { roomId, roomTitle: headerTitle })}
        />
      )}

      <KeyboardAvoidingView
        // keyboard-controller KAV — "padding" works on both platforms and avoids
        // the Android edge-to-edge "fly-to-top" that RN's behavior="height" hit.
        behavior="padding"
        keyboardVerticalOffset={0}
        style={{ flex: 1 }}
      >
        {msgsQ.isLoading ? (
          <View style={styles.centerFill}>
            <ActivityIndicator color={theme.colors.primary} />
          </View>
        ) : (
          <FlatList
            ref={listRef}
            data={messages}
            inverted
            keyExtractor={(m) => m.messageId}
            contentContainerStyle={{ paddingVertical: 12, paddingHorizontal: 14, gap: 10 }}
            keyboardShouldPersistTaps="handled"
            keyboardDismissMode="interactive"
            onEndReached={hasMore ? loadOlder : undefined}
            onEndReachedThreshold={0.3}
            onScrollToIndexFailed={(info) => {
              // Variable row heights → scrollToIndex can miss; approximate then retry.
              listRef.current?.scrollToOffset({ offset: info.averageItemLength * info.index, animated: true });
              setTimeout(() => {
                try {
                  listRef.current?.scrollToIndex({ index: info.index, viewPosition: 0.5, animated: true });
                } catch {
                  /* give up silently */
                }
              }, 300);
            }}
            ListFooterComponent={
              loadingOlder && hasMore ? (
                <ActivityIndicator color={theme.colors.muted} style={{ marginVertical: 12 }} />
              ) : undefined
            }
            ListEmptyComponent={
              <View style={[styles.centerFill, { paddingTop: 80 }]}>
                <Text style={{ color: theme.colors.muted }}>{t('worldChat.empty')}</Text>
              </View>
            }
            renderItem={({ item, index }) => {
              // Inverted list: data is newest-first, so the chronologically
              // older neighbour sits at index+1. Show a date divider above the
              // first message of each calendar day.
              const older = messages[index + 1];
              const showDate = shouldShowDateDivider(
                older ? new Date(older.createdAt) : null,
                new Date(item.createdAt),
              );
              const content =
                item.type === 'system' ? (
                  <SystemRow msg={item} />
                ) : (
              <SwipeToReply
                enabled={!closed}
                onReply={() => setReplyingTo(item)}
                onEdit={
                  item.userId === myId && (!item.type || item.type === 'text')
                    ? () => onEditSwipe(item)
                    : undefined
                }
              >
                <Row
                  msg={item}
                  mine={item.userId === myId}
                  isCreator={!!creatorId && item.userId === creatorId}
                  highlighted={item.messageId === highlightedId}
                  onLongPress={() => openMessageMenu(item)}
                  onOpenUser={() => openRosterUser(item.userId)}
                  onReplyJump={item.replyTo ? () => jumpToMessage(item.replyTo!.messageId) : undefined}
                  onOpenPhoto={() => item.photoUrl && setViewerPhoto(item.photoUrl)}
                  autoTranslate={autoTranslate}
                  translation={trans[item.messageId]}
                  collapsed={!!collapsed[item.messageId]}
                  onRequestTranslation={requestTranslation}
                  onToggleTranslation={() => toggleTranslation(item.messageId)}
                />
              </SwipeToReply>
                );
              return (
                <>
                  {showDate && <DateDivider date={new Date(item.createdAt)} />}
                  {content}
                </>
              );
            }}
          />
        )}

        {/* Composer (hidden once a custom room is closed) */}
        {closed ? (
          <View style={[styles.composer, { backgroundColor: theme.colors.bg, borderTopColor: theme.colors.line, justifyContent: 'center' }]}>
            <Text style={{ flex: 1, textAlign: 'center', color: theme.colors.muted, fontSize: 13.5 }}>
              {t('worldChat.rooms.closedNotice')}
            </Text>
          </View>
        ) : (
          <ChatComposer
            value={draft}
            onChangeText={setDraft}
            onSend={onSend}
            maxLength={BODY_MAX}
            mentionCandidates={rosterUsers}
            placeholder={nativePlaceholder(roomId, i18n.language)}
            disabled={sending || uploadingPhoto || sendingVoice}
            onPickPhotoFromLibrary={pickGallery}
            onTakePhoto={pickCamera}
            onVoiceRecorded={(uri, durationMs) => sendVoiceFromUri(uri, durationMs)}
            replyTo={
              replyingTo
                ? {
                    id: replyingTo.messageId,
                    text:
                      replyingTo.type === 'photo'
                        ? replyingTo.caption || '📷'
                        : replyingTo.type === 'voice'
                          ? '🎙️'
                          : replyingTo.body,
                    name: t('worldChat.reply.banner', { name: replyingTo.displayName }),
                  }
                : null
            }
            onCancelReply={() => setReplyingTo(null)}
            editing={editingMsg ? { id: editingMsg.messageId, preview: editingMsg.body } : null}
            onCancelEdit={() => {
              setEditingMsg(null);
              setDraft('');
            }}
          />
        )}
      </KeyboardAvoidingView>

      {/* Long-press menu is now the NATIVE action sheet (openMessageMenu) — the old
          RN-Modal <Sheet> here could fly to the top under Android 15 edge-to-edge. */}

      {/* Preview + optional caption before sending a photo */}
      <PhotoConfirmModal
        uri={pendingPhoto}
        open={pendingPhoto !== null}
        sending={uploadingPhoto}
        onCancel={() => {
          if (!uploadingPhoto) setPendingPhoto(null);
        }}
        onSend={confirmSendPhoto}
      />

      {/* Full-screen photo viewer */}
      <Modal visible={!!viewerPhoto} transparent statusBarTranslucent animationType="fade" onRequestClose={() => setViewerPhoto(null)}>
        <PhotoViewer
          open={!!viewerPhoto}
          photos={viewerPhoto ? [viewerPhoto] : []}
          initialIndex={0}
          onClose={() => setViewerPhoto(null)}
        />
      </Modal>

      {/* Premium upsell — shown when a free user swipes to edit a message. */}
      <UpgradePremiumSheet
        open={!!upsellReason}
        onClose={() => setUpsellReason(null)}
        reason={upsellReason ?? undefined}
      />


    </SafeAreaView>
  );
}

/** mIRC-style join/leave line: centered, muted, fades in. */
function SystemRow({ msg }: { msg: WorldChatMessage }) {
  const theme = useTheme();
  const { t } = useTranslation();
  const opacity = React.useRef(new Animated.Value(0)).current;
  React.useEffect(() => {
    Animated.timing(opacity, { toValue: 1, duration: 280, useNativeDriver: true }).start();
  }, [opacity]);
  const sys = msg.system;
  const name = sys?.name ?? msg.displayName;
  let text: string;
  let levelUp = false;
  if (sys?.kind === 'levelup') {
    levelUp = true;
    const title = sys.titleKey ? t(sys.titleKey) : '';
    text = t('plaza.levelUp', { name, level: sys.level, title }).trim();
  } else if (sys?.kind === 'leave') {
    text = t('plaza.userLeft', { name });
  } else {
    text = t('plaza.userJoined', { name });
  }
  return (
    <Animated.View style={{ opacity, alignItems: 'center', paddingVertical: levelUp ? 3 : 1 }}>
      <Text
        style={{
          fontSize: levelUp ? 12.5 : 12,
          fontWeight: levelUp ? '700' : '400',
          color: levelUp ? theme.colors.primary : theme.colors.muted,
          textAlign: 'center',
        }}
      >
        {text}
      </Text>
    </Animated.View>
  );
}

function Row({
  msg,
  mine,
  isCreator,
  highlighted,
  onLongPress,
  onOpenUser,
  onReplyJump,
  onOpenPhoto,
  autoTranslate,
  translation,
  collapsed,
  onRequestTranslation,
  onToggleTranslation,
}: {
  msg: WorldChatMessage;
  mine: boolean;
  isCreator?: boolean;
  highlighted?: boolean;
  onLongPress: () => void;
  onOpenUser: () => void;
  onReplyJump?: () => void;
  onOpenPhoto: () => void;
  autoTranslate: boolean;
  translation?: TransEntry;
  collapsed: boolean;
  onRequestTranslation: (m: WorldChatMessage) => void;
  onToggleTranslation: () => void;
}) {
  const bubbleMax = useBubbleMaxWidth(0.92);
  const theme = useTheme();
  const { t } = useTranslation();
  const isTextMsg = (!msg.type || msg.type === 'text') && !!msg.body?.trim();

  // Lazily request a translation when this (foreign) row mounts. Own messages
  // are skipped — you wrote them. The parent dedupes repeat requests.
  React.useEffect(() => {
    if (autoTranslate && !mine && isTextMsg) onRequestTranslation(msg);
  }, [autoTranslate, mine, isTextMsg, msg, onRequestTranslation]);
  // "🇲🇾 吉隆坡 · jacky teh" — location prefix when known, else just the name.
  const loc = [countryCodeToFlag(msg.countryCode), msg.city || ''].filter(Boolean).join(' ');
  const senderLabel = loc ? `${loc} · ${msg.displayName}` : msg.displayName;
  // Plaza identity (§9.3) — username color by tier; level badge (§9.2).
  const tier = msg.identity?.tier;
  const nameColor = tier ? tierColor(theme, tier) : theme.colors.text;
  const level = msg.identity?.level;
  const isPhoto = msg.type === 'photo' && !!msg.photoUrl;
  const isVoice = msg.type === 'voice' && !!msg.voiceUrl;
  const voiceSecs = Math.max(1, Math.round((msg.voiceDurationMs ?? 0) / 1000));
  // The outer container is a plain View, NOT a Pressable. A row-spanning
  // Pressable with onLongPress swallows taps on the photo/voice bubbles nested
  // inside it (the same trap ChatDetailScreen documents) — that's why the photo
  // viewer never opened and voice never played. Long-press now lives on each
  // bubble Pressable below, exactly like the private-chat rows.
  return (
    <View
      style={{
        flexDirection: mine ? 'row-reverse' : 'row',
        gap: 10,
        alignItems: 'flex-start',
        borderRadius: 12,
        paddingVertical: highlighted ? 4 : 0,
        backgroundColor: highlighted ? theme.colors.primarySoft : 'transparent',
      }}
    >
      <Pressable onPress={onOpenUser} disabled={mine}>
        <Avatar name={msg.displayName || '?'} uri={msg.avatarUrl} avatarIdx={idxFor(msg.userId)} size={40} />
      </Pressable>
      <View style={{ flex: 1, alignItems: mine ? 'flex-end' : 'flex-start' }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, marginBottom: 3 }}>
          {!mine && (
            <Pressable onPress={onOpenUser}>
              <NameWithBadge
                name={senderLabel}
                official={msg.isOfficial}
                verified={msg.isVerified}
                premium={msg.isPremium}
                numberOfLines={1}
                badgeSize={13}
                textStyle={{ fontSize: 12.5, fontWeight: '700', color: nameColor }}
              />
            </Pressable>
          )}
          {!mine && tier === 'legend' && <Text style={{ fontSize: 11 }}>{tierEmoji('legend')}</Text>}
          {!mine && level != null && level >= 2 && (
            <View style={{ borderWidth: 1, borderColor: nameColor, borderRadius: 999, paddingHorizontal: 5 }}>
              <Text style={{ fontSize: 9.5, fontWeight: '800', color: nameColor }}>Lv{level}</Text>
            </View>
          )}
          {isCreator && <Crown size={12} color={theme.colors.primary} />}
          <Text style={{ fontSize: 11, color: theme.colors.muted }}>{shortTime(msg.createdAt)}</Text>
        </View>

        {/* Quoted reply — tap to jump to the original. Brand-color left border. */}
        {msg.replyTo && (
          <Pressable
            onPress={onReplyJump}
            style={{
              maxWidth: bubbleMax,
              marginBottom: 4,
              backgroundColor: theme.colors.surface2,
              borderRadius: 10,
              borderLeftWidth: 3,
              borderLeftColor: theme.colors.primary,
              paddingVertical: 5,
              paddingHorizontal: 9,
            }}
          >
            <Text numberOfLines={1} style={{ fontSize: 11.5, fontWeight: '700', color: theme.colors.primary }}>
              {msg.replyTo.displayName}
            </Text>
            <Text numberOfLines={1} style={{ fontSize: 12.5, color: theme.colors.muted }}>
              {msg.replyTo.type === 'photo'
                ? msg.replyTo.body || '📷'
                : msg.replyTo.type === 'voice'
                  ? '🎙️'
                  : msg.replyTo.body}
            </Text>
          </Pressable>
        )}

        {isPhoto ? (
          <Pressable
            onPress={onOpenPhoto}
            onLongPress={onLongPress}
            delayLongPress={300}
            style={{ borderRadius: 14, overflow: 'hidden', maxWidth: bubbleMax }}
          >
            <ExpoImage
              source={{ uri: msg.photoUrl! }}
              style={{ width: 220, height: 280, backgroundColor: theme.colors.surface2 }}
              contentFit="cover"
              cachePolicy="memory-disk"
              transition={120}
            />
            {!!msg.caption && (
              <View
                style={{
                  position: 'absolute',
                  left: 0,
                  right: 0,
                  bottom: 0,
                  paddingHorizontal: 10,
                  paddingVertical: 6,
                  backgroundColor: 'rgba(0,0,0,0.4)',
                }}
              >
                <Text numberOfLines={2} style={{ color: '#FFFFFF', fontSize: 13, lineHeight: 18 }}>
                  {msg.caption}
                </Text>
              </View>
            )}
          </Pressable>
        ) : isVoice ? (
          <Pressable onLongPress={onLongPress} delayLongPress={300}>
          <View
            style={{
              flexDirection: 'row',
              alignItems: 'center',
              gap: 10,
              maxWidth: bubbleMax,
              backgroundColor: mine ? theme.colors.primary : theme.colors.surface2,
              borderRadius: 20,
              paddingHorizontal: 14,
              paddingVertical: 10,
            }}
          >
            <VoicePlayButton
              url={msg.voiceUrl!}
              size={22}
              color={mine ? '#FFFFFF' : theme.colors.primaryDeep}
            />
            {/* simple static waveform glyph (matches private chat) */}
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 2 }}>
              {[10, 18, 13, 22, 15, 9, 17, 12].map((h, i) => (
                <View
                  key={i}
                  style={{
                    width: 3,
                    height: h,
                    borderRadius: 2,
                    backgroundColor: mine ? 'rgba(255,255,255,0.85)' : theme.colors.muted,
                  }}
                />
              ))}
            </View>
            <Text
              style={{ fontSize: 12, fontWeight: '600', color: mine ? '#FFFFFF' : theme.colors.text2 }}
            >
              {voiceSecs}s
            </Text>
          </View>
          </Pressable>
        ) : (
          <>
            <Pressable onLongPress={onLongPress} delayLongPress={300}>
            <View
              style={{
                maxWidth: bubbleMax,
                backgroundColor: mine ? theme.colors.primary : theme.colors.surface,
                borderWidth: mine ? 0 : 1,
                borderColor: theme.colors.line,
                borderRadius: 16,
                paddingHorizontal: 13,
                paddingVertical: 9,
              }}
            >
              <Text style={{ fontSize: 16, lineHeight: 22, color: mine ? '#FFFFFF' : theme.colors.text }}>
                {msg.body}
                {msg.edited ? (
                  <Text style={{ fontSize: 11, color: mine ? 'rgba(255,255,255,0.7)' : theme.colors.muted }}>
                    {'  '}{t('chat.message.edited')}
                  </Text>
                ) : null}
              </Text>
            </View>
            </Pressable>
            {autoTranslate && !mine && (
              <TranslationBlock entry={translation} collapsed={collapsed} onToggle={onToggleTranslation} />
            )}
          </>
        )}
      </View>
    </View>
  );
}

/** Translated line under a foreign-language bubble. Tap to hide/show the
 *  translation. Hidden while loading the source itself, and for messages
 *  already in the reader's language ('same') or that failed ('error'). */
function TranslationBlock({
  entry,
  collapsed,
  onToggle,
}: {
  entry?: TransEntry;
  collapsed: boolean;
  onToggle: () => void;
}) {
  const bubbleMax = useBubbleMaxWidth(0.92);
  const theme = useTheme();
  const { t } = useTranslation();
  if (!entry || entry.status === 'same' || entry.status === 'error') return null;

  if (entry.status === 'loading') {
    return (
      <View style={{ marginTop: 4, flexDirection: 'row', alignItems: 'center', gap: 6 }}>
        <ActivityIndicator size="small" color={theme.colors.muted} />
        <Text style={{ fontSize: 12, color: theme.colors.muted }}>{t('worldChat.translation.translating')}</Text>
      </View>
    );
  }

  if (collapsed) {
    return (
      <Pressable onPress={onToggle} hitSlop={6} style={{ marginTop: 3 }}>
        <Text style={{ fontSize: 12, fontWeight: '600', color: theme.colors.secondary }}>
          🌐 {t('worldChat.translation.show')}
        </Text>
      </Pressable>
    );
  }

  return (
    <Pressable
      onPress={onToggle}
      hitSlop={4}
      style={{
        marginTop: 4,
        maxWidth: bubbleMax,
        borderLeftWidth: 2,
        borderLeftColor: theme.colors.secondary,
        paddingLeft: 8,
        paddingVertical: 1,
      }}
    >
      <Text
        style={{
          fontSize: 10.5,
          fontWeight: '700',
          letterSpacing: 0.3,
          color: theme.colors.secondary,
          marginBottom: 1,
        }}
      >
        🌐 {t('worldChat.translation.label')}
      </Text>
      <Text style={{ fontSize: 14.5, lineHeight: 20, color: theme.colors.text2 }}>{entry.text}</Text>
    </Pressable>
  );
}

function ActionRow({
  label,
  danger,
  centered,
  onPress,
}: {
  label: string;
  danger?: boolean;
  centered?: boolean;
  onPress: () => void;
}) {
  const theme = useTheme();
  return (
    <Pressable
      onPress={onPress}
      style={({ pressed }) => ({
        paddingVertical: 15,
        paddingHorizontal: 8,
        alignItems: centered ? 'center' : 'flex-start',
        opacity: pressed ? 0.6 : 1,
      })}
    >
      <Text style={{ fontSize: 15, fontWeight: '600', color: danger ? '#D14B4B' : theme.colors.text }}>
        {label}
      </Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  header: {
    paddingHorizontal: 20,
    paddingVertical: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
    // zIndex orders RN's own sibling layout so the header sits above the inverted
    // messages list. NO `elevation`: on Android elevation paints a Material drop
    // shadow on ALL FOUR sides, which reads as a dark rectangular outline boxing
    // the whole header (the user-reported Android-only outline; iOS ignores
    // elevation). The header action taps (⋮/share/roster) work via zIndex + the
    // explicit 40×40 headerBtn hit targets, so dropping elevation costs nothing.
    // Same fix as ChatDetail; lost when builds cut off origin/main where PR #249
    // never merged — re-applied in Build 81.
    zIndex: 10,
  },
  // Header action hit target — explicit 40×40 so Android delivers the tap (a
  // bare icon + hitSlop was unreliable). Icon is centered, so it reads the same.
  headerBtn: { width: 40, height: 40, alignItems: 'center', justifyContent: 'center' },
  headerBtnCompact: { width: 34, height: 40, alignItems: 'center', justifyContent: 'center' },
  centerFill: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  composer: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    gap: 10,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
});
