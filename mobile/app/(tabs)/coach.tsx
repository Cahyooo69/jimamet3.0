import React, { useState, useEffect, useRef, useCallback } from 'react';
import {
  View,
  Text,
  StyleSheet,
  TextInput,
  TouchableOpacity,
  ScrollView,
  KeyboardAvoidingView,
  Platform,
  ActivityIndicator,
  RefreshControl,
  Animated,
  AccessibilityInfo,
  Keyboard,
} from 'react-native';
import { useFocusEffect } from 'expo-router';
import { Feather } from '@expo/vector-icons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import Colors, { Fonts } from '@/constants/Colors';
import { AnimatedSegmentedTabs, AnimatedSwitchPanel } from '@/components/AnimatedSegmentedTabs';
import { AppModal } from '@/components/AppModal';
import { showDialog } from '@/components/AppDialog';
import { PrimaryButton } from '@/components/PrimaryButton';
import {
  apiListCoachSessions,
  apiCreateCoachSession,
  apiGetCoachSession,
  apiDeleteCoachSession,
  apiSendCoachMessage,
  apiCreateConsultation,
  apiDeleteConsultation,
  apiListConsultations,
  apiSendChat,
} from '@/lib/api';
import {
  CoachSessionItem,
  MessageItem,
  ConsultationItem,
  buildReferralMessage,
  formatConsultationPreview,
  formatDateTimeWib,
  formatTime,
  getConsultationStatusMeta,
  hasConsultationIntent,
  sanitizeCoachReply,
} from '@/components/coach/types';
import { SessionHistoryModal } from '@/components/coach/SessionHistoryModal';
import { ConsultationRoom } from '@/components/coach/ConsultationRoom';

const quickReplies = [
  'Analisis nutrisi hari ini',
  'Rekomendasi makan malam',
  'Tips diet sehat',
  'Saya punya keluhan kesehatan',
];

function createWelcomeMessage(): MessageItem {
  return {
    id: 'welcome',
    sender: 'ai',
    message:
      'Halo! Saya NutriCoach AI, asisten nutrisi klinis Anda. Bagaimana saya bisa membantu pola makan atau kesehatan Anda hari ini?',
    sent_at: new Date().toISOString(),
  };
}

function renderFormattedText(text: string, isUser: boolean) {
  const parts = text.split(/(\*\*[^*\n]+\*\*|\*[^*\n]+\*)/g);
  return (
    <Text style={[styles.bubbleText, isUser ? styles.bubbleTextUser : styles.bubbleTextAi]}>
      {parts.map((part, index) => {
        if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
          return (
            <Text key={index} style={{ fontFamily: Fonts.semiBold }}>
              {part.slice(2, -2)}
            </Text>
          );
        }
        if (part.startsWith('*') && part.endsWith('*') && part.length > 2) {
          return (
            <Text key={index} style={{ fontStyle: 'italic' }}>
              {part.slice(1, -1)}
            </Text>
          );
        }
        // Clean stray unclosed bold markers from older truncated replies
        return part.replace(/\*\*/g, '');
      })}
    </Text>
  );
}

function TypingBubble() {
  const dots = useRef([new Animated.Value(0.35), new Animated.Value(0.35), new Animated.Value(0.35)]).current;

  useEffect(() => {
    let anim: Animated.CompositeAnimation | null = null;
    let active = true;

    AccessibilityInfo.isReduceMotionEnabled()
      .then((reduced) => {
        if (!active || reduced) return;
        anim = Animated.loop(
          Animated.stagger(
            160,
            dots.map((val) =>
              Animated.sequence([
                Animated.timing(val, { toValue: 1, duration: 320, useNativeDriver: true }),
                Animated.timing(val, { toValue: 0.35, duration: 320, useNativeDriver: true }),
              ])
            )
          )
        );
        anim.start();
      })
      .catch(() => {});

    return () => {
      active = false;
      anim?.stop();
    };
  }, [dots]);

  return (
    <View style={[styles.messageRow, styles.messageRowAi]} accessibilityLiveRegion="polite">
      <View style={styles.avatarAi}>
        <Feather name="activity" size={16} color={Colors.primary} />
      </View>
      <View style={[styles.bubble, styles.bubbleAi, styles.typingBubble]}>
        <Text style={styles.bubbleAuthor}>NutriCoach AI</Text>
        <View style={styles.typingRow}>
          <View style={styles.typingDots}>
            {dots.map((opacity, idx) => (
              <Animated.View key={idx} style={[styles.typingDot, { opacity }]} />
            ))}
          </View>
          <Text style={styles.typingText}>Menyusun jawaban...</Text>
        </View>
      </View>
    </View>
  );
}

export default function CoachScreen() {
  const insets = useSafeAreaInsets();
  const [viewMode, setViewMode] = useState<'coach' | 'consultation'>('coach');
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [sessions, setSessions] = useState<CoachSessionItem[]>([]);
  const [historyModalVisible, setHistoryModalVisible] = useState(false);
  const [messages, setMessages] = useState<MessageItem[]>([]);
  const [consultations, setConsultations] = useState<ConsultationItem[]>([]);
  const [consultationError, setConsultationError] = useState<string | null>(null);
  const [deletingConsultationId, setDeletingConsultationId] = useState<string | null>(null);
  const [selectedConsultationId, setSelectedConsultationId] = useState<string | null>(null);
  const [input, setInput] = useState('');
  const [loading, setLoading] = useState(true);
  const [switchingSession, setSwitchingSession] = useState(false);
  const [creatingSession, setCreatingSession] = useState(false);
  const [deletingSessionId, setDeletingSessionId] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [sending, setSending] = useState(false);
  const [referringId, setReferringId] = useState<string | null>(null);
  const [referredIds, setReferredIds] = useState<Record<string, string>>({});
  const [newConsultModalVisible, setNewConsultModalVisible] = useState(false);
  const [newConsultMessage, setNewConsultMessage] = useState('');
  const [creatingConsultation, setCreatingConsultation] = useState(false);
  const scrollRef = useRef<React.ComponentRef<typeof ScrollView>>(null);
  const activeSessionRef = useRef<string | null>(null);
  const sessionsRef = useRef<CoachSessionItem[]>([]);
  sessionsRef.current = sessions;

  const selectedConsultation =
    consultations.find((c) => c.id === selectedConsultationId) || null;

  const loadConsultations = useCallback(async () => {
    try {
      const res = await apiListConsultations();
      if (res.ok && Array.isArray(res.data)) {
        setConsultations(res.data);
        setConsultationError(null);
      } else {
        setConsultationError(res.data?.error || 'Gagal memuat daftar konsultasi Ahli Gizi.');
      }
    } catch {
      setConsultationError('Tidak dapat terhubung ke server untuk memuat konsultasi.');
    }
  }, []);

  const loadSessions = useCallback(async (currentSessionId?: string | null) => {
    try {
      const sessionRes = await apiListCoachSessions();
      if (sessionRes.ok && Array.isArray(sessionRes.data)) {
        setSessions(sessionRes.data);
        const targetId = currentSessionId ?? activeSessionRef.current;
        if (sessionRes.data.length > 0 && !targetId) {
          const first = sessionRes.data[0];
          activeSessionRef.current = first.id;
          setSessionId(first.id);
          const detail = await apiGetCoachSession(first.id);
          if (activeSessionRef.current !== first.id) return;
          if (detail.ok && Array.isArray(detail.data?.messages) && detail.data.messages.length > 0) {
            setMessages(detail.data.messages);
          } else {
            setMessages([createWelcomeMessage()]);
          }
        } else if (sessionRes.data.length === 0) {
          activeSessionRef.current = null;
          setSessionId(null);
          setMessages([createWelcomeMessage()]);
        }
      }
    } catch (e) {
      console.warn('Init coach error:', e);
    }
  }, [sessionId]);

  useEffect(() => {
    let active = true;
    Promise.all([loadSessions(null), loadConsultations()]).finally(() => {
      if (active) setLoading(false);
    });
    return () => {
      active = false;
    };
  }, []);

  // Keep consultation count and status fresh whenever returning from another tab
  useFocusEffect(
    useCallback(() => {
      loadConsultations();
    }, [loadConsultations])
  );

  useEffect(() => {
    if (viewMode === 'consultation') {
      loadConsultations();
    }
  }, [viewMode, loadConsultations]);

  useEffect(() => {
    if (viewMode !== 'coach' || loading || switchingSession) return;
    const raf = requestAnimationFrame(() => {
      scrollRef.current?.scrollToEnd({ animated: false });
    });
    const timer = setTimeout(() => {
      scrollRef.current?.scrollToEnd({ animated: false });
    }, 80);
    return () => {
      cancelAnimationFrame(raf);
      clearTimeout(timer);
    };
  }, [viewMode, sessionId, loading, switchingSession]);

  useEffect(() => {
    if (viewMode !== 'coach') return;
    const event = Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow';
    const sub = Keyboard.addListener(event, () => {
      scrollRef.current?.scrollToEnd({ animated: true });
    });
    return () => sub.remove();
  }, [viewMode]);

  const onRefreshChat = async () => {
    setRefreshing(true);
    const targetSessionId = activeSessionRef.current;
    try {
      await Promise.all([loadSessions(), loadConsultations()]);
      if (targetSessionId) {
        const detail = await apiGetCoachSession(targetSessionId);
        if (
          activeSessionRef.current === targetSessionId &&
          detail.ok &&
          Array.isArray(detail.data?.messages)
        ) {
          setMessages(detail.data.messages.length > 0 ? detail.data.messages : [createWelcomeMessage()]);
        }
      }
    } catch {
      // Refresh errors keep existing chat state cleanly
    } finally {
      setRefreshing(false);
    }
  };

  const onRefreshConsultations = async () => {
    setRefreshing(true);
    await loadConsultations();
    setRefreshing(false);
  };

  const openHistoryModal = () => {
    setHistoryModalVisible(true);
    apiListCoachSessions()
      .then((res) => {
        if (res.ok && Array.isArray(res.data)) setSessions(res.data);
      })
      .catch(() => {});
  };

  const hasUserMessages = messages.some((m) => m.sender === 'user');

  const createNewSession = async (confirm = true) => {
    if (creatingSession || sending) return;

    if (sessionId && !hasUserMessages) {
      setHistoryModalVisible(false);
      setMessages([createWelcomeMessage()]);
      return;
    }

    const doCreate = async () => {
      if (creatingSession) return;
      try {
        setCreatingSession(true);
        const created = await apiCreateCoachSession('Sesi NutriCoach');
        if (created.ok && created.data?.id) {
          const newSess = created.data;
          activeSessionRef.current = newSess.id;
          setSessionId(newSess.id);
          setSessions((prev) => [newSess, ...prev.filter((s) => s.id !== newSess.id)]);
          setMessages([createWelcomeMessage()]);
          setHistoryModalVisible(false);
        } else {
          showDialog({ title: 'Error', message: created.data?.error || 'Gagal membuat sesi baru.', tone: 'danger' });
        }
      } catch {
        showDialog({ title: 'Error', message: 'Gagal membuat sesi baru.', tone: 'danger' });
      } finally {
        setCreatingSession(false);
      }
    };

    if (confirm && hasUserMessages) {
      showDialog({
        title: 'Mulai Sesi Baru?',
        message: 'Riwayat percakapan saat ini akan disimpan dan sesi baru yang bersih akan dimulai.',
        tone: 'info',
        icon: 'plus-circle',
        buttons: [
          { text: 'Batal', style: 'cancel' },
          { text: 'Sesi Baru', onPress: doCreate },
        ],
      });
    } else {
      await doCreate();
    }
  };

  const selectSession = async (id: string) => {
    setHistoryModalVisible(false);
    if (id === activeSessionRef.current) return;
    activeSessionRef.current = id;
    setSwitchingSession(true);
    setSessionId(id);
    try {
      const detail = await apiGetCoachSession(id);
      if (activeSessionRef.current !== id) return;
      if (detail.ok && Array.isArray(detail.data?.messages)) {
        setMessages(detail.data.messages.length > 0 ? detail.data.messages : [createWelcomeMessage()]);
      } else {
        showDialog({ title: 'Error', message: detail.data?.error || 'Gagal memuat sesi percakapan.', tone: 'danger' });
      }
    } catch {
      if (activeSessionRef.current === id) {
        showDialog({ title: 'Error', message: 'Gagal memuat sesi percakapan.', tone: 'danger' });
      }
    } finally {
      if (activeSessionRef.current === id) setSwitchingSession(false);
    }
  };

  const handleDeleteSession = (id: string) => {
    if (deletingSessionId) return;
    showDialog({
      title: 'Hapus Sesi?',
      message: 'Riwayat chat sesi ini akan dihapus permanen.',
      tone: 'danger',
      icon: 'trash-2',
      buttons: [
        { text: 'Batal', style: 'cancel' },
        {
          text: 'Hapus',
          style: 'destructive',
          onPress: async () => {
            setDeletingSessionId(id);
            try {
              const { ok } = await apiDeleteCoachSession(id);
              if (!ok) {
                showDialog({ title: 'Error', message: 'Gagal menghapus sesi.', tone: 'danger' });
                return;
              }
              const remaining = sessionsRef.current.filter((s) => s.id !== id);
              setSessions(remaining);
              if (activeSessionRef.current === id) {
                if (remaining.length > 0) {
                  await selectSession(remaining[0].id);
                } else {
                  activeSessionRef.current = null;
                  setSessionId(null);
                  setMessages([createWelcomeMessage()]);
                  setHistoryModalVisible(false);
                }
              }
            } catch {
              showDialog({ title: 'Error', message: 'Gagal menghapus sesi.', tone: 'danger' });
            } finally {
              setDeletingSessionId(null);
            }
          },
        },
      ],
    });
  };

  const handleSend = async (customText?: string) => {
    const textToSend = (customText ?? input).trim();
    if (!textToSend || sending || creatingSession) return;

    const userMsg: MessageItem = {
      id: String(Date.now()),
      sender: 'user',
      message: textToSend,
      sent_at: new Date().toISOString(),
    };

    setMessages((prev) => [...prev, userMsg]);
    if (!customText) setInput('');
    setSending(true);

    setTimeout(() => {
      scrollRef.current?.scrollToEnd({ animated: true });
    }, 100);

    let activeId = activeSessionRef.current;
    try {
      if (!activeId) {
        const created = await apiCreateCoachSession('Sesi NutriCoach');
        if (!created.ok || !created.data?.id) {
          throw new Error(created.data?.error || 'Gagal membuat sesi chat.');
        }
        activeId = String(created.data.id);
        activeSessionRef.current = activeId;
        setSessionId(activeId);
        setSessions((prev) => [created.data, ...prev]);
      }

      const { ok, data } = await apiSendCoachMessage(activeId, textToSend);
      if (data?.session?.id) {
        setSessions((prev) => [data.session, ...prev.filter((s) => s.id !== data.session.id)]);
      }
      if (activeSessionRef.current !== activeId) return;

      const replyText = data?.reply;
      if (ok && replyText) {
        const aiMsg: MessageItem = {
          id: String(Date.now() + 1),
          sender: 'ai',
          message: replyText,
          needs_consultation: data.needs_consultation,
          sent_at: new Date().toISOString(),
        };
        setMessages((prev) => [...prev, aiMsg]);
      } else {
        setMessages((prev) => prev.filter((m) => m.id !== userMsg.id));
        if (!customText) setInput(textToSend);
        showDialog({ title: 'Error', message: data?.error || data?.detail || 'NutriCoach tidak merespons.', tone: 'danger' });
      }
    } catch (err: any) {
      if (!activeId || activeSessionRef.current === activeId) {
        setMessages((prev) => prev.filter((m) => m.id !== userMsg.id));
        if (!customText) setInput(textToSend);
        showDialog({
          title: 'Koneksi Error',
          message: err?.message || 'Gagal mengirim pesan ke server AI.',
          tone: 'danger',
        });
      }
    } finally {
      setSending(false);
      if (!activeId || activeSessionRef.current === activeId) {
        setTimeout(() => {
          scrollRef.current?.scrollToEnd({ animated: true });
        }, 100);
      }
    }
  };

  const handleReferToNutritionist = async (msgId: string, aiMessage: string) => {
    const existingConsulId = referredIds[msgId];
    if (existingConsulId) {
      setViewMode('consultation');
      setSelectedConsultationId(existingConsulId);
      return;
    }
    if (referringId) return;
    try {
      setReferringId(msgId);
      const msgIndex = messages.findIndex((m) => m.id === msgId);
      let userComplaint: string | undefined;
      for (let i = msgIndex - 1; i >= 0; i -= 1) {
        if (messages[i].sender === 'user') {
          userComplaint = messages[i].message;
          break;
        }
      }
      const pesanRujukan = buildReferralMessage(userComplaint, sanitizeCoachReply(aiMessage));
      const res = await apiCreateConsultation(pesanRujukan);
      if (res.ok && res.data?.id) {
        const consulId = String(res.data.id);
        setReferredIds((prev) => ({ ...prev, [msgId]: consulId }));

        await apiSendChat(
          consulId,
          userComplaint?.trim() ||
            'Halo Ahli Gizi, saya ingin berkonsultasi mengenai pola makan dan kondisi nutrisi saya.'
        ).catch(() => {});

        const consulRes = await apiListConsultations();
        if (consulRes.ok && Array.isArray(consulRes.data)) {
          setConsultations(consulRes.data);
        } else {
          setConsultations((prev) => [res.data, ...prev]);
        }

        setViewMode('consultation');
        setSelectedConsultationId(consulId);
      } else {
        showDialog({
          title: 'Error',
          message: res.data?.error || res.data?.detail || 'Gagal membuat permintaan konsultasi.',
          tone: 'danger',
        });
      }
    } catch {
      showDialog({ title: 'Error', message: 'Gagal mengajukan rujukan konsultasi.', tone: 'danger' });
    } finally {
      setReferringId(null);
    }
  };

  const handleCreateDirectConsultation = async () => {
    const topic = newConsultMessage.trim();
    if (!topic) {
      showDialog({
        title: 'Isi Topik Konsultasi',
        message: 'Tuliskan singkat keluhan atau pertanyaan gizi yang ingin Anda konsultasikan.',
        tone: 'warning',
      });
      return;
    }
    if (creatingConsultation) return;
    setCreatingConsultation(true);
    try {
      const res = await apiCreateConsultation(topic);
      if (res.ok && res.data?.id) {
        const consulId = String(res.data.id);
        await apiSendChat(consulId, topic).catch(() => {});

        const consulRes = await apiListConsultations();
        if (consulRes.ok && Array.isArray(consulRes.data)) {
          setConsultations(consulRes.data);
        } else {
          setConsultations((prev) => [res.data, ...prev]);
        }

        setNewConsultMessage('');
        setNewConsultModalVisible(false);
        setViewMode('consultation');
        setSelectedConsultationId(consulId);
      } else {
        showDialog({
          title: 'Error',
          message: res.data?.error || res.data?.detail || 'Gagal membuat sesi konsultasi baru.',
          tone: 'danger',
        });
      }
    } catch {
      showDialog({
        title: 'Koneksi Error',
        message: 'Gagal terhubung ke server saat membuat konsultasi.',
        tone: 'danger',
      });
    } finally {
      setCreatingConsultation(false);
    }
  };

  const handleDeleteConsultation = (consultationId: string) => {
    if (deletingConsultationId) return;
    showDialog({
      title: 'Hapus Riwayat Konsultasi?',
      message: 'Riwayat konsultasi ini akan dihapus permanen.',
      tone: 'danger',
      icon: 'trash-2',
      buttons: [
        { text: 'Batal', style: 'cancel' },
        {
          text: 'Hapus',
          style: 'destructive',
          onPress: async () => {
            setDeletingConsultationId(consultationId);
            try {
              const { ok, data } = await apiDeleteConsultation(consultationId);
              if (!ok) {
                showDialog({
                  title: 'Error',
                  message: data?.error || 'Gagal menghapus riwayat konsultasi.',
                  tone: 'danger',
                });
                return;
              }
              setConsultations((prev) => prev.filter((c) => c.id !== consultationId));
              if (selectedConsultationId === consultationId) {
                setSelectedConsultationId(null);
              }
            } catch {
              showDialog({
                title: 'Error',
                message: 'Gagal terhubung ke server saat menghapus konsultasi.',
                tone: 'danger',
              });
            } finally {
              setDeletingConsultationId(null);
            }
          },
        },
      ],
    });
  };

  if (loading) {
    return (
      <View style={styles.centerContainer}>
        <ActivityIndicator size="large" color={Colors.primary} />
      </View>
    );
  }

  return (
    <KeyboardAvoidingView
      style={styles.container}
      behavior="padding"
    >
      {/* Crisp White Header */}
      <View style={[styles.header, { paddingTop: Math.max(insets.top + 14, 48) }]}>
        <View style={styles.headerTopRow}>
          <Text style={styles.headerTitle}>NutriCoach AI</Text>

          {viewMode === 'coach' ? (
            <View style={styles.headerActions}>
              <TouchableOpacity
                style={styles.historyBtn}
                onPress={openHistoryModal}
                activeOpacity={0.8}
                accessibilityRole="button"
                accessibilityLabel="Riwayat sesi chat"
              >
                <Feather name="clock" size={14} color={Colors.textSecondary} />
                <Text style={styles.historyBtnText}>Riwayat</Text>
              </TouchableOpacity>

              <TouchableOpacity
                style={[styles.newChatBtn, creatingSession && { opacity: 0.6 }]}
                onPress={() => createNewSession(true)}
                activeOpacity={0.8}
                disabled={creatingSession}
                accessibilityRole="button"
                accessibilityLabel="Mulai chat baru"
              >
                <Feather name="plus-circle" size={14} color={Colors.primary} />
                <Text style={styles.newChatBtnText}>Chat Baru</Text>
              </TouchableOpacity>
            </View>
          ) : !selectedConsultation ? (
            <TouchableOpacity
              style={styles.newChatBtn}
              onPress={() => setNewConsultModalVisible(true)}
              activeOpacity={0.8}
              accessibilityRole="button"
              accessibilityLabel="Tambah konsultasi ahli gizi baru"
            >
              <Feather name="plus" size={15} color={Colors.primary} />
              <Text style={styles.newChatBtnText}>Konsultasi</Text>
            </TouchableOpacity>
          ) : null}
        </View>

        <Text style={styles.headerSubtitle}>Konsultasi gizi berbasis AI klinis & rujukan ahli gizi.</Text>

        <AnimatedSegmentedTabs
          items={[
            { key: 'coach', label: 'Chat AI' },
            { key: 'consultation', label: `Konsultasi Ahli Gizi (${consultations.length})` },
          ]}
          activeKey={viewMode}
          onChange={setViewMode}
        />
      </View>

      <AnimatedSwitchPanel activeKey={viewMode} style={{ flex: 1 }}>
      {viewMode === 'coach' ? (
        <>
          <ScrollView
            ref={scrollRef}
            style={styles.chatScroll}
            contentContainerStyle={styles.chatContent}
            showsVerticalScrollIndicator={false}
            keyboardShouldPersistTaps="handled"
            keyboardDismissMode={Platform.OS === 'ios' ? 'interactive' : 'on-drag'}
            onLayout={() => scrollRef.current?.scrollToEnd({ animated: false })}
            onContentSizeChange={() => scrollRef.current?.scrollToEnd({ animated: true })}
            refreshControl={
              <RefreshControl
                refreshing={refreshing}
                onRefresh={onRefreshChat}
                colors={[Colors.primary]}
                tintColor={Colors.primary}
              />
            }
          >
            {switchingSession ? (
              <View style={{ paddingVertical: 32, alignItems: 'center' }}>
                <ActivityIndicator size="small" color={Colors.primary} />
              </View>
            ) : (
              messages.map((item, idx) => {
                const isUser = item.sender === 'user';
                let prevUserMsg: string | undefined;
                if (!isUser) {
                  for (let i = idx - 1; i >= 0; i -= 1) {
                    if (messages[i].sender === 'user') {
                      prevUserMsg = messages[i].message;
                      break;
                    }
                  }
                }
                const showConsultationCta =
                  !isUser &&
                  item.id !== 'welcome' &&
                  (Boolean(item.needs_consultation) || hasConsultationIntent(prevUserMsg, item.message));
                const displayMessage = isUser ? item.message : sanitizeCoachReply(item.message);
                const alreadyReferred = Boolean(referredIds[item.id]);
                const isReferring = referringId === item.id;
                return (
                  <View
                    key={item.id}
                    style={[styles.messageRow, isUser ? styles.messageRowUser : styles.messageRowAi]}
                  >
                    {!isUser && (
                      <View style={styles.avatarAi}>
                        <Feather name="activity" size={16} color={Colors.primary} />
                      </View>
                    )}

                    <View style={[styles.bubble, isUser ? styles.bubbleUser : styles.bubbleAi]}>
                      {!isUser && <Text style={styles.bubbleAuthor}>NutriCoach AI</Text>}
                      {renderFormattedText(displayMessage, isUser)}

                      {showConsultationCta && (
                        <TouchableOpacity
                          style={[
                            styles.consultCtaButton,
                            alreadyReferred && styles.referButtonDone,
                            referringId !== null && !alreadyReferred && styles.referButtonDisabled,
                          ]}
                          onPress={() => handleReferToNutritionist(item.id, item.message)}
                          activeOpacity={0.85}
                          disabled={referringId !== null && !alreadyReferred}
                          accessibilityRole="button"
                          accessibilityLabel={
                            alreadyReferred ? 'Buka chat dengan Ahli Gizi' : 'Chat dengan Ahli Gizi'
                          }
                        >
                          {isReferring ? (
                            <ActivityIndicator size="small" color="#FFFFFF" />
                          ) : (
                            <Feather
                              name={alreadyReferred ? 'check-circle' : 'message-circle'}
                              size={15}
                              color={alreadyReferred ? Colors.primary : '#FFFFFF'}
                            />
                          )}
                          <Text
                            style={[
                              styles.referButtonText,
                              alreadyReferred && styles.referButtonTextDone,
                            ]}
                          >
                            {isReferring
                              ? 'Menghubungkan ke Ahli Gizi...'
                              : alreadyReferred
                              ? 'Buka Chat Ahli Gizi'
                              : 'Chat dengan Ahli Gizi'}
                          </Text>
                          {!isReferring && (
                            <Feather
                              name="arrow-right"
                              size={14}
                              color={alreadyReferred ? Colors.primary : '#FFFFFF'}
                            />
                          )}
                        </TouchableOpacity>
                      )}

                      <Text style={[styles.bubbleTime, isUser ? styles.bubbleTimeUser : styles.bubbleTimeAi]}>
                        {formatTime(item.sent_at)}
                      </Text>
                    </View>
                  </View>
                );
              })
            )}

            {sending && <TypingBubble />}
          </ScrollView>

          {!hasUserMessages && !sending && !switchingSession && !input.trim() && (
            <View style={styles.quickRepliesContainer}>
              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                keyboardShouldPersistTaps="handled"
                contentContainerStyle={styles.quickRepliesScroll}
              >
                {quickReplies.map((reply) => (
                  <TouchableOpacity
                    key={reply}
                    style={[styles.quickReplyChip, sending && { opacity: 0.5 }]}
                    onPress={() => handleSend(reply)}
                    activeOpacity={0.8}
                    disabled={sending}
                    hitSlop={{ top: 4, bottom: 4, left: 2, right: 2 }}
                  >
                    <Text style={styles.quickReplyText}>{reply}</Text>
                  </TouchableOpacity>
                ))}
              </ScrollView>
            </View>
          )}

          <View style={styles.inputBar}>
            <TextInput
              style={styles.textInput}
              placeholder="Tanyakan pola makan, kalori, atau diet..."
              placeholderTextColor={Colors.textMuted}
              value={input}
              onChangeText={setInput}
              onFocus={() => setTimeout(() => scrollRef.current?.scrollToEnd({ animated: true }), 120)}
              autoCapitalize="sentences"
              maxLength={4000}
              multiline
            />
            <TouchableOpacity
              style={[styles.sendButton, (!input.trim() || sending) && styles.sendButtonDisabled]}
              onPress={() => handleSend()}
              disabled={!input.trim() || sending}
              activeOpacity={0.85}
              accessibilityRole="button"
              accessibilityLabel="Kirim pesan ke NutriCoach AI"
            >
              <Feather name="send" size={18} color="#FFFFFF" />
            </TouchableOpacity>
          </View>
        </>
      ) : selectedConsultation ? (
        <ConsultationRoom
          key={selectedConsultation.id}
          consultation={selectedConsultation}
          onBack={() => setSelectedConsultationId(null)}
          onRefreshStatus={loadConsultations}
        />
      ) : (
        <ScrollView
          style={styles.chatScroll}
          contentContainerStyle={styles.consultationContent}
          showsVerticalScrollIndicator={false}
          refreshControl={
            <RefreshControl
              refreshing={refreshing}
              onRefresh={onRefreshConsultations}
              colors={[Colors.primary]}
              tintColor={Colors.primary}
            />
          }
        >
          {consultationError && (
            <View style={styles.consultationErrorBanner} accessibilityRole="alert">
              <Text style={styles.consultationErrorText}>{consultationError}</Text>
              <TouchableOpacity
                style={styles.consultationRetryBtn}
                onPress={loadConsultations}
                activeOpacity={0.8}
                accessibilityRole="button"
                accessibilityLabel="Coba muat ulang daftar konsultasi"
              >
                <Text style={styles.consultationRetryText}>Coba Lagi</Text>
              </TouchableOpacity>
            </View>
          )}

          {consultations.length > 0 ? (
            consultations.map((c) => {
              const statusMeta = getConsultationStatusMeta(c);
              const isDeleting = deletingConsultationId === c.id;
              return (
                <View key={c.id} style={styles.consultationCard}>
                  <TouchableOpacity
                    style={styles.consultationCardBody}
                    onPress={() => setSelectedConsultationId(c.id)}
                    activeOpacity={0.8}
                    disabled={isDeleting}
                    accessibilityRole="button"
                    accessibilityLabel={`Buka konsultasi ${statusMeta.label}`}
                  >
                    <View style={styles.consultationTop}>
                      <Text style={styles.consultationDate}>{formatDateTimeWib(c.created_at)}</Text>
                      <View style={[styles.statusBadge, { backgroundColor: statusMeta.bg }]}>
                        <Text style={[styles.statusText, { color: statusMeta.color }]}>
                          {statusMeta.label}
                        </Text>
                      </View>
                    </View>

                    {c.handled_by ? (
                      <View style={styles.handledByBadge}>
                        <Feather name="user-check" size={13} color={Colors.primary} />
                        <Text style={styles.handledByText}>Ditangani oleh: {c.handled_by}</Text>
                      </View>
                    ) : null}

                    <Text style={styles.consultationMsg} numberOfLines={3}>
                      {formatConsultationPreview(c.coach_message)}
                    </Text>

                    {c.nutritionist_notes?.trim() ? (
                      <View style={styles.notesPreviewBox}>
                        <Feather name="file-text" size={13} color={Colors.info} />
                        <Text style={styles.notesPreviewText} numberOfLines={2}>
                          Catatan Ahli Gizi: {c.nutritionist_notes.trim()}
                        </Text>
                      </View>
                    ) : null}
                  </TouchableOpacity>

                  <View style={styles.consultationCardFooter}>
                    <TouchableOpacity
                      style={styles.openChatBtn}
                      onPress={() => setSelectedConsultationId(c.id)}
                      activeOpacity={0.8}
                      disabled={isDeleting}
                      accessibilityRole="button"
                    >
                      <Text
                        style={[
                          styles.openChatHint,
                          statusMeta.isClosed && styles.openChatHintClosed,
                        ]}
                      >
                        {statusMeta.isClosed ? 'Lihat ringkasan & riwayat' : 'Lanjutkan obrolan'}
                      </Text>
                      <Feather
                        name="chevron-right"
                        size={16}
                        color={statusMeta.isClosed ? Colors.textMuted : Colors.primary}
                      />
                    </TouchableOpacity>

                    {statusMeta.isClosed && (
                      <TouchableOpacity
                        style={styles.deleteConsultBtn}
                        onPress={() => handleDeleteConsultation(c.id)}
                        disabled={deletingConsultationId !== null}
                        activeOpacity={0.8}
                        accessibilityRole="button"
                        accessibilityLabel="Hapus riwayat konsultasi"
                      >
                        {isDeleting ? (
                          <ActivityIndicator size="small" color={Colors.error} />
                        ) : (
                          <Feather name="trash-2" size={16} color={Colors.error} />
                        )}
                      </TouchableOpacity>
                    )}
                  </View>
                </View>
              );
            })
          ) : !consultationError ? (
            <View style={styles.emptyConsultationCard}>
              <View style={styles.emptyIconCircle}>
                <Feather name="user-check" size={28} color={Colors.primary} />
              </View>
              <Text style={styles.emptyConsultationTitle}>Belum Ada Konsultasi</Text>
              <Text style={styles.emptyConsultationSubtitle}>
                Mulai obrolan langsung dengan Ahli Gizi klinis untuk membahas keluhan atau target nutrisi Anda.
              </Text>
              <PrimaryButton
                label="Mulai Konsultasi"
                icon="plus"
                onPress={() => setNewConsultModalVisible(true)}
                style={styles.emptyStartBtn}
              />
            </View>
          ) : null}
        </ScrollView>
      )}
      </AnimatedSwitchPanel>

      <SessionHistoryModal
        visible={historyModalVisible}
        sessions={sessions}
        activeSessionId={sessionId}
        deletingSessionId={deletingSessionId}
        creatingSession={creatingSession}
        onClose={() => setHistoryModalVisible(false)}
        onSelectSession={selectSession}
        onDeleteSession={handleDeleteSession}
        onCreateNewSession={() => createNewSession(false)}
      />

      <AppModal
        visible={newConsultModalVisible}
        onClose={() => {
          if (!creatingConsultation) setNewConsultModalVisible(false);
        }}
        backdropAccessibilityLabel="Tutup form konsultasi baru"
      >
        <View style={styles.newConsultCard}>
          <View style={styles.newConsultHeader}>
            <View style={styles.newConsultTitleRow}>
              <View style={styles.newConsultIconCircle}>
                <Feather name="user-check" size={16} color={Colors.primary} />
              </View>
              <Text style={styles.newConsultTitle}>Konsultasi Ahli Gizi</Text>
            </View>
            <TouchableOpacity
              onPress={() => setNewConsultModalVisible(false)}
              disabled={creatingConsultation}
              style={styles.newConsultCloseBtn}
              accessibilityRole="button"
              accessibilityLabel="Tutup"
            >
              <Feather name="x" size={20} color={Colors.textSecondary} />
            </TouchableOpacity>
          </View>

          <Text style={styles.newConsultSub}>
            Ceritakan keluhan, kondisi kesehatan, atau target gizi yang ingin Anda diskusikan dengan Ahli Gizi.
          </Text>

          <TextInput
            style={styles.newConsultInput}
            placeholder="Contoh: Saya ingin mengatur pola makan harian untuk menurunkan berat badan dengan aman..."
            placeholderTextColor={Colors.textMuted}
            accessibilityLabel="Topik atau keluhan konsultasi"
            value={newConsultMessage}
            onChangeText={setNewConsultMessage}
            multiline
            maxLength={1500}
            textAlignVertical="top"
          />

          <View style={styles.newConsultActions}>
            <TouchableOpacity
              style={styles.newConsultCancelBtn}
              onPress={() => setNewConsultModalVisible(false)}
              disabled={creatingConsultation}
              accessibilityRole="button"
            >
              <Text style={styles.newConsultCancelText}>Batal</Text>
            </TouchableOpacity>
            <PrimaryButton
              label="Mulai Chat"
              icon="send"
              loading={creatingConsultation}
              onPress={handleCreateDirectConsultation}
              style={{ flex: 1 }}
            />
          </View>
        </View>
      </AppModal>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: Colors.surface,
  },
  centerContainer: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    backgroundColor: Colors.surface,
  },
  header: {
    paddingHorizontal: 18,
    paddingBottom: 14,
    backgroundColor: Colors.surfaceCard,
    borderBottomWidth: 1,
    borderBottomColor: Colors.border,
    gap: 8,
  },
  headerTopRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: 8,
  },
  headerActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  headerTitle: {
    fontSize: 21,
    fontFamily: Fonts.semiBold,
    color: Colors.text,
  },
  headerSubtitle: {
    fontSize: 13,
    fontFamily: Fonts.regular,
    color: Colors.textMuted,
  },
  historyBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    backgroundColor: Colors.surface,
    paddingHorizontal: 12,
    minHeight: 44,
    borderRadius: 10,
  },
  historyBtnText: {
    fontSize: 12,
    fontFamily: Fonts.medium,
    color: Colors.textSecondary,
  },
  newChatBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    backgroundColor: Colors.primaryLight,
    paddingHorizontal: 12,
    minHeight: 44,
    borderRadius: 10,
  },
  newChatBtnText: {
    fontSize: 12,
    fontFamily: Fonts.semiBold,
    color: Colors.primary,
  },
  chatScroll: {
    flex: 1,
  },
  chatContent: {
    padding: 16,
    paddingBottom: 20,
  },
  messageRow: {
    flexDirection: 'row',
    width: '100%',
    marginBottom: 14,
  },
  messageRowUser: {
    justifyContent: 'flex-end',
  },
  messageRowAi: {
    justifyContent: 'flex-start',
  },
  avatarAi: {
    width: 34,
    height: 34,
    borderRadius: 17,
    backgroundColor: Colors.primaryLight,
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: 8,
    marginTop: 2,
  },
  bubble: {
    flex: 1,
    borderRadius: 14,
    padding: 14,
    gap: 4,
  },
  typingBubble: {
    paddingVertical: 10,
    paddingHorizontal: 14,
    gap: 6,
  },
  typingRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  typingDots: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  typingDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    backgroundColor: Colors.primary,
  },
  typingText: {
    flexShrink: 1,
    fontSize: 13,
    fontFamily: Fonts.medium,
    color: Colors.textSecondary,
  },
  bubbleUser: {
    backgroundColor: Colors.primary,
    borderBottomRightRadius: 4,
  },
  bubbleAi: {
    backgroundColor: Colors.surfaceCard,
    borderBottomLeftRadius: 4,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 1 },
    shadowOpacity: 0.03,
    shadowRadius: 4,
    elevation: 1,
  },
  bubbleAuthor: {
    fontSize: 11,
    fontFamily: Fonts.semiBold,
    color: Colors.primary,
  },
  bubbleText: {
    fontSize: 14,
    fontFamily: Fonts.regular,
    lineHeight: 21,
  },
  bubbleTextUser: {
    color: '#FFFFFF',
  },
  bubbleTextAi: {
    color: Colors.text,
  },
  bubbleTime: {
    fontSize: 10,
    fontFamily: Fonts.regular,
    marginTop: 2,
    alignSelf: 'flex-end',
  },
  bubbleTimeUser: {
    color: Colors.primaryLight,
  },
  bubbleTimeAi: {
    color: Colors.textMuted,
  },
  referButtonDone: {
    backgroundColor: Colors.primaryLight,
    borderWidth: 1,
    borderColor: Colors.primarySoft,
  },
  referButtonDisabled: {
    opacity: 0.75,
  },
  referButtonText: {
    flexShrink: 1,
    fontSize: 13,
    fontFamily: Fonts.semiBold,
    color: '#FFFFFF',
    textAlign: 'center',
  },
  referButtonTextDone: {
    color: Colors.primary,
  },
  quickRepliesContainer: {
    paddingVertical: 8,
    backgroundColor: Colors.surfaceCard,
    borderTopWidth: 1,
    borderTopColor: Colors.border,
  },
  quickRepliesScroll: {
    paddingHorizontal: 16,
    gap: 8,
  },
  quickReplyChip: {
    backgroundColor: Colors.surface,
    paddingHorizontal: 14,
    minHeight: 38,
    justifyContent: 'center',
    borderRadius: 999,
    borderWidth: 1,
    borderColor: Colors.border,
  },
  quickReplyText: {
    fontSize: 12,
    fontFamily: Fonts.medium,
    color: Colors.textSecondary,
  },
  inputBar: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 10,
    paddingHorizontal: 14,
    backgroundColor: Colors.surfaceCard,
    borderTopWidth: 1,
    borderTopColor: Colors.border,
    gap: 10,
  },
  textInput: {
    flex: 1,
    backgroundColor: Colors.surface,
    borderRadius: 22,
    paddingHorizontal: 16,
    paddingVertical: 10,
    fontSize: 14,
    fontFamily: Fonts.regular,
    color: Colors.text,
    maxHeight: 100,
  },
  sendButton: {
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: Colors.primary,
    alignItems: 'center',
    justifyContent: 'center',
  },
  sendButtonDisabled: {
    opacity: 0.45,
  },
  consultationContent: {
    padding: 16,
    paddingBottom: 40,
    gap: 12,
  },
  consultationErrorBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
    backgroundColor: Colors.errorContainer,
    borderWidth: 1,
    borderColor: Colors.errorBorder,
    borderRadius: 12,
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
  consultationErrorText: {
    flex: 1,
    fontSize: 13,
    fontFamily: Fonts.medium,
    color: Colors.error,
  },
  consultationRetryBtn: {
    minHeight: 44,
    justifyContent: 'center',
    paddingHorizontal: 12,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: Colors.error,
    backgroundColor: Colors.surfaceCard,
  },
  consultationRetryText: {
    fontSize: 12,
    fontFamily: Fonts.semiBold,
    color: Colors.error,
  },
  consultationCard: {
    backgroundColor: Colors.surfaceCard,
    borderRadius: 12,
    padding: 16,
    gap: 10,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 1 },
    shadowOpacity: 0.03,
    shadowRadius: 4,
    elevation: 1,
  },
  consultationCardBody: {
    gap: 10,
  },
  consultationTop: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  consultationDate: {
    fontSize: 12,
    fontFamily: Fonts.medium,
    color: Colors.textMuted,
  },
  statusBadge: {
    paddingHorizontal: 9,
    paddingVertical: 3,
    borderRadius: 6,
  },
  statusText: {
    fontSize: 11,
    fontFamily: Fonts.semiBold,
  },
  handledByBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    backgroundColor: Colors.primaryLight,
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: 6,
    alignSelf: 'flex-start',
  },
  handledByText: {
    fontSize: 11,
    fontFamily: Fonts.semiBold,
    color: Colors.primary,
  },
  consultationMsg: {
    fontSize: 13,
    fontFamily: Fonts.regular,
    color: Colors.text,
    lineHeight: 20,
  },
  notesPreviewBox: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 6,
    backgroundColor: Colors.infoContainer,
    borderWidth: 1,
    borderColor: Colors.infoBorder,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  notesPreviewText: {
    flex: 1,
    fontSize: 12,
    fontFamily: Fonts.regular,
    color: '#1E3A8A',
    lineHeight: 17,
  },
  consultationCardFooter: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    paddingTop: 6,
    borderTopWidth: 1,
    borderTopColor: Colors.border,
  },
  openChatBtn: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    minHeight: 44,
  },
  openChatHint: {
    fontSize: 13,
    fontFamily: Fonts.semiBold,
    color: Colors.primary,
  },
  openChatHintClosed: {
    color: Colors.textMuted,
  },
  deleteConsultBtn: {
    width: 44,
    height: 44,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 10,
    backgroundColor: Colors.errorContainer,
  },
  emptyConsultationCard: {
    backgroundColor: Colors.surfaceCard,
    borderRadius: 12,
    padding: 28,
    alignItems: 'center',
    gap: 8,
  },
  emptyIconCircle: {
    width: 58,
    height: 58,
    borderRadius: 29,
    backgroundColor: Colors.primaryLight,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 4,
  },
  emptyConsultationTitle: {
    fontSize: 16,
    fontFamily: Fonts.semiBold,
    color: Colors.text,
  },
  emptyConsultationSubtitle: {
    fontSize: 13,
    fontFamily: Fonts.regular,
    color: Colors.textMuted,
    textAlign: 'center',
    lineHeight: 19,
  },
  emptyStartBtn: {
    marginTop: 8,
    width: '100%',
  },
  consultCtaButton: {
    marginTop: 10,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 7,
    backgroundColor: Colors.primary,
    borderRadius: 10,
    minHeight: 44,
    paddingHorizontal: 14,
  },
  newConsultCard: {
    backgroundColor: Colors.surfaceCard,
    borderRadius: 16,
    padding: 20,
    gap: 12,
  },
  newConsultHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  newConsultTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  newConsultIconCircle: {
    width: 34,
    height: 34,
    borderRadius: 17,
    backgroundColor: Colors.primaryLight,
    alignItems: 'center',
    justifyContent: 'center',
  },
  newConsultTitle: {
    fontSize: 16,
    fontFamily: Fonts.semiBold,
    color: Colors.text,
  },
  newConsultCloseBtn: {
    width: 44,
    height: 44,
    marginRight: -8,
    alignItems: 'center',
    justifyContent: 'center',
  },
  newConsultSub: {
    fontSize: 13,
    fontFamily: Fonts.regular,
    color: Colors.textMuted,
    lineHeight: 19,
  },
  newConsultInput: {
    minHeight: 104,
    maxHeight: 160,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: Colors.border,
    backgroundColor: Colors.surface,
    paddingHorizontal: 14,
    paddingVertical: 12,
    fontSize: 14,
    fontFamily: Fonts.regular,
    color: Colors.text,
    lineHeight: 20,
  },
  newConsultActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    marginTop: 4,
  },
  newConsultCancelBtn: {
    minHeight: 52,
    paddingHorizontal: 16,
    borderRadius: 10,
    backgroundColor: Colors.surface,
    borderWidth: 1,
    borderColor: Colors.border,
    alignItems: 'center',
    justifyContent: 'center',
  },
  newConsultCancelText: {
    fontSize: 14,
    fontFamily: Fonts.medium,
    color: Colors.textSecondary,
  },
});
