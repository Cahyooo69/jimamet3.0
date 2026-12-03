import React, { useState, useEffect, useRef } from 'react';
import {
  View,
  Text,
  StyleSheet,
  TextInput,
  TouchableOpacity,
  ScrollView,
  ActivityIndicator,
  RefreshControl,
  Keyboard,
  Platform,
} from 'react-native';
import { Feather } from '@expo/vector-icons';
import Colors, { Fonts } from '@/constants/Colors';
import { showDialog } from '@/components/AppDialog';
import { apiListChat, apiMarkChatStatus, apiSendChat, getWsConsultationUrl } from '@/lib/api';
import {
  ConsultationItem,
  ConsultationChatMessage,
  MAX_CONSULTATION_CHAT_LENGTH,
  POLLING_FALLBACK_INTERVAL_MS,
  WS_HEARTBEAT_INTERVAL_MS,
  formatTime,
  formatConsultationPreview,
  getConsultationStatusMeta,
} from './types';

interface ConsultationRoomProps {
  consultation: ConsultationItem;
  onBack: () => void;
  onRefreshStatus: () => Promise<void>;
}

export function ConsultationRoom({
  consultation,
  onBack,
  onRefreshStatus,
}: ConsultationRoomProps) {
  const [chats, setChats] = useState<ConsultationChatMessage[]>([]);
  const [input, setInput] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [sending, setSending] = useState(false);
  const [wsConnected, setWsConnected] = useState(false);

  const scrollRef = useRef<React.ComponentRef<typeof ScrollView>>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const statusMeta = getConsultationStatusMeta(consultation);

  const markNutritionistMessagesRead = (list: ConsultationChatMessage[]) => {
    const unreadIds = list
      .filter((m) => m.sender === 'nutritionist' && m.status !== 'read' && m.id)
      .map((m) => m.id);
    if (unreadIds.length > 0) {
      apiMarkChatStatus(consultation.id, 'read', unreadIds).catch(() => {});
    }
  };

  const fetchHistory = async (scroll = false) => {
    setError(null);
    try {
      const { ok, data } = await apiListChat(consultation.id);
      if (ok && Array.isArray(data)) {
        setChats(data);
        markNutritionistMessagesRead(data);
        if (scroll) {
          setTimeout(() => scrollRef.current?.scrollToEnd({ animated: true }), 100);
        }
      } else {
        setError((data as { error?: string; detail?: string })?.error || (data as { detail?: string })?.detail || 'Gagal memuat pesan konsultasi.');
      }
    } catch {
      setError('Gagal terhubung ke server untuk memuat pesan.');
    }
  };

  useEffect(() => {
    let active = true;
    setLoading(true);
    Promise.all([fetchHistory(true), onRefreshStatus()]).finally(() => {
      if (active) setLoading(false);
    });
    return () => {
      active = false;
    };
  }, [consultation.id]);

  useEffect(() => {
    if (loading) return;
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
  }, [loading, consultation.id]);

  useEffect(() => {
    const event = Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow';
    const sub = Keyboard.addListener(event, () => {
      scrollRef.current?.scrollToEnd({ animated: true });
    });
    return () => sub.remove();
  }, []);

  // WebSocket real-time connection with heartbeat and exponential-backoff reconnect
  useEffect(() => {
    if (statusMeta.isClosed) {
      setWsConnected(false);
      return;
    }

    let cancelled = false;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
    let pongTimeoutTimer: ReturnType<typeof setTimeout> | null = null;
    let hasConnectedOnce = false;
    let attempt = 0;

    const clearHeartbeat = () => {
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      if (pongTimeoutTimer) {
        clearTimeout(pongTimeoutTimer);
        pongTimeoutTimer = null;
      }
    };

    const scheduleReconnect = () => {
      if (cancelled) return;
      const delay = Math.min(2000 * Math.pow(2, attempt), 30000);
      attempt += 1;
      reconnectTimer = setTimeout(connect, delay);
    };

    const connect = async () => {
      try {
        const wsUrl = await getWsConsultationUrl(consultation.id);
        if (cancelled) return;
        if (!wsUrl) {
          setWsConnected(false);
          scheduleReconnect();
          return;
        }
        const ws = new WebSocket(wsUrl);

        ws.onopen = () => {
          attempt = 0;
          if (!cancelled) {
            setWsConnected(true);
            onRefreshStatus();
            if (hasConnectedOnce) {
              // Backfill any messages, edits, or status updates missed while disconnected
              fetchHistory(false);
            }
            hasConnectedOnce = true;
            clearHeartbeat();
            heartbeatTimer = setInterval(() => {
              if (ws.readyState === WebSocket.OPEN) {
                try {
                  ws.send(JSON.stringify({ type: 'ping', ts: Date.now() }));
                  if (pongTimeoutTimer) clearTimeout(pongTimeoutTimer);
                  pongTimeoutTimer = setTimeout(() => {
                    try {
                      ws.close();
                    } catch {}
                  }, 10000);
                } catch {}
              }
            }, WS_HEARTBEAT_INTERVAL_MS);
          }
        };

        ws.onmessage = (event) => {
          if (cancelled) return;
          try {
            const data = JSON.parse(event.data);
            if (data.type === 'pong') {
              if (pongTimeoutTimer) {
                clearTimeout(pongTimeoutTimer);
                pongTimeoutTimer = null;
              }
              return;
            }
            if (data.type === 'chat_message') {
              setChats((prev) => {
                if (prev.some((m) => m.id === data.id && data.id !== '')) return prev;
                return [
                  ...prev,
                  {
                    id: data.id || `ws-${Date.now()}`,
                    sender: data.sender,
                    message: data.message,
                    sent_at: data.sent_at || new Date().toISOString(),
                    status: data.sender === 'nutritionist' ? 'read' : data.status || 'sent',
                  },
                ];
              });
              if (data.sender === 'nutritionist' && data.id) {
                apiMarkChatStatus(consultation.id, 'read', [String(data.id)]).catch(() => {});
              }
              setTimeout(() => scrollRef.current?.scrollToEnd({ animated: true }), 100);
            } else if (data.type === 'message_status') {
              const idSet =
                Array.isArray(data.message_ids) && data.message_ids.length > 0
                  ? new Set<string>(data.message_ids.map(String))
                  : null;
              const rank: Record<string, number> = { pending: 0, sent: 1, delivered: 2, read: 3 };
              setChats((prev) =>
                prev.map((m) => {
                  if (m.sender !== data.target_sender) return m;
                  if (idSet && !idSet.has(m.id)) return m;
                  const curRank = rank[m.status || 'sent'] ?? 1;
                  const nextRank = rank[data.status] ?? 1;
                  return nextRank > curRank ? { ...m, status: data.status } : m;
                })
              );
            } else if (data.type === 'chat_edited' && data.id) {
              setChats((prev) =>
                prev.map((m) =>
                  m.id === data.id
                    ? {
                        ...m,
                        message: data.message ?? m.message,
                        edited_at: data.edited_at || new Date().toISOString(),
                      }
                    : m
                )
              );
            } else if (data.type === 'chat_deleted' && data.id) {
              setChats((prev) => prev.filter((m) => m.id !== data.id));
            } else if (data.type === 'consultation_updated') {
              onRefreshStatus();
            }
          } catch {}
        };

        ws.onclose = (event) => {
          clearHeartbeat();
          if (cancelled) return;
          setWsConnected(false);
          // Do not spin-reconnect on terminal server close codes (4401 revoked, 4403 forbidden, 4404 deleted)
          if (event.code === 4401 || event.code === 4403 || event.code === 4404) {
            if (event.code === 4404) onRefreshStatus();
            return;
          }
          scheduleReconnect();
        };

        ws.onerror = () => {
          if (!cancelled) setWsConnected(false);
        };

        wsRef.current = ws;
      } catch {
        if (cancelled) return;
        setWsConnected(false);
        scheduleReconnect();
      }
    };

    connect();

    return () => {
      cancelled = true;
      clearHeartbeat();
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (wsRef.current) {
        wsRef.current.onclose = null;
        wsRef.current.close();
        wsRef.current = null;
      }
      setWsConnected(false);
    };
  }, [consultation.id, statusMeta.isClosed]);

  // Fallback polling while WS disconnected, plus periodic status refresh on open sessions
  useEffect(() => {
    if (statusMeta.isClosed) return;
    let ticks = 0;
    const timer = setInterval(async () => {
      ticks += 1;
      if (!wsConnected) {
        try {
          const { ok, data } = await apiListChat(consultation.id);
          if (ok && Array.isArray(data)) {
            markNutritionistMessagesRead(data);
            setChats((prev) => {
              if (prev.length !== data.length) return data;
              const changed = data.some(
                (m: ConsultationChatMessage, i: number) =>
                  prev[i]?.id !== m.id ||
                  prev[i]?.message !== m.message ||
                  prev[i]?.status !== m.status ||
                  prev[i]?.edited_at !== m.edited_at
              );
              return changed ? data : prev;
            });
          }
        } catch {}
      }
      if (ticks % 3 === 0) {
        onRefreshStatus();
      }
    }, POLLING_FALLBACK_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [consultation.id, statusMeta.isClosed, wsConnected, onRefreshStatus]);

  const handleRefresh = async () => {
    setRefreshing(true);
    await Promise.all([fetchHistory(false), onRefreshStatus()]);
    setRefreshing(false);
  };

  const handleSend = async () => {
    if (!input.trim() || sending || statusMeta.isClosed) return;
    const textToSend = input.trim();
    setInput('');
    setSending(true);

    try {
      const { ok, data } = await apiSendChat(consultation.id, textToSend);
      if (ok) {
        const realId = data?.id || `local-${Date.now()}`;
        setChats((prev) => {
          if (prev.some((m) => m.id === realId)) return prev;
          return [
            ...prev,
            {
              id: realId,
              sender: data?.sender === 'nutritionist' ? 'nutritionist' : 'user',
              message: data?.message || textToSend,
              sent_at: data?.sent_at || new Date().toISOString(),
            },
          ];
        });
        setTimeout(() => scrollRef.current?.scrollToEnd({ animated: true }), 100);
      } else {
        setInput(textToSend);
        onRefreshStatus();
        showDialog({
          title: 'Error',
          message: data?.error || data?.detail || 'Gagal mengirim pesan ke ahli gizi.',
          tone: 'danger',
        });
      }
    } catch {
      setInput(textToSend);
      showDialog({ title: 'Koneksi Error', message: 'Terjadi gangguan jaringan.', tone: 'danger' });
    } finally {
      setSending(false);
    }
  };

  return (
    <View style={{ flex: 1 }}>
      <View style={styles.roomHeader}>
        <TouchableOpacity
          style={styles.backBtn}
          onPress={onBack}
          activeOpacity={0.8}
          accessibilityRole="button"
          accessibilityLabel="Kembali ke daftar konsultasi"
        >
          <Feather name="arrow-left" size={18} color={Colors.text} />
          <Text style={styles.backBtnText}>Kembali</Text>
        </TouchableOpacity>
        <View style={{ alignItems: 'flex-end', gap: 3 }}>
          <View style={styles.roomStatusRow}>
            {!statusMeta.isClosed && (
              <View style={styles.wsStatusPill}>
                <View style={[styles.wsDot, { backgroundColor: wsConnected ? Colors.primary : Colors.warning }]} />
                <Text style={styles.wsStatusText}>{wsConnected ? 'Real-time' : 'Sinkronisasi'}</Text>
              </View>
            )}
            <View style={[styles.roomBadge, { backgroundColor: statusMeta.bg }]}>
              <Text style={[styles.roomBadgeText, { color: statusMeta.color }]}>
                {statusMeta.label}
              </Text>
            </View>
          </View>
          {consultation.handled_by ? (
            <Text style={styles.roomDoctorSub}>{consultation.handled_by}</Text>
          ) : null}
        </View>
      </View>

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
            onRefresh={handleRefresh}
            colors={[Colors.primary]}
            tintColor={Colors.primary}
          />
        }
      >
        <View style={styles.initialCaseBox}>
          <View style={styles.initialCaseTop}>
            <Feather name="clipboard" size={14} color={Colors.primary} />
            <Text style={styles.initialCaseTitle}>Ringkasan Rujukan Awal</Text>
          </View>
          <Text style={styles.initialCaseMsg}>{formatConsultationPreview(consultation.coach_message)}</Text>
        </View>

        {consultation.nutritionist_notes?.trim() ? (
          <View style={styles.notesBox}>
            <View style={styles.initialCaseTop}>
              <Feather name="file-text" size={14} color={Colors.info} />
              <Text style={styles.notesTitle}>Catatan Ahli Gizi</Text>
            </View>
            <Text style={styles.notesMsg}>{consultation.nutritionist_notes.trim()}</Text>
          </View>
        ) : null}

        {error && (
          <View style={styles.errorBanner} accessibilityRole="alert">
            <Text style={styles.errorText}>{error}</Text>
            <TouchableOpacity
              style={styles.retryBtn}
              onPress={() => {
                setLoading(true);
                fetchHistory(true).finally(() => setLoading(false));
              }}
              accessibilityRole="button"
              activeOpacity={0.8}
            >
              <Text style={styles.retryBtnText}>Coba Lagi</Text>
            </TouchableOpacity>
          </View>
        )}

        {loading ? (
          <View style={{ paddingVertical: 20, alignItems: 'center' }}>
            <ActivityIndicator size="small" color={Colors.primary} />
          </View>
        ) : chats.length > 0 ? (
          chats.map((msg, index) => {
            const isUser = msg.sender === 'user';
            return (
              <View
                key={msg.id || index}
                style={[styles.messageRow, isUser ? styles.messageRowUser : styles.messageRowAi]}
              >
                {!isUser && (
                  <View style={styles.avatarDoctor}>
                    <Feather name="user-check" size={15} color={Colors.primary} />
                  </View>
                )}

                <View style={[styles.bubble, isUser ? styles.bubbleUser : styles.bubbleDoctor]}>
                  {!isUser && (
                    <Text style={styles.bubbleDoctorAuthor}>
                      {consultation.handled_by || 'Ahli Gizi Klinis'}
                    </Text>
                  )}
                  <Text style={[styles.bubbleText, isUser ? styles.bubbleTextUser : styles.bubbleTextAi]}>
                    {msg.message}
                  </Text>
                  <Text style={[styles.bubbleTime, isUser ? styles.bubbleTimeUser : styles.bubbleTimeAi]}>
                    {msg.edited_at ? '(diedit) · ' : ''}
                    {formatTime(msg.sent_at)}
                    {isUser
                      ? msg.status === 'read'
                        ? '  ✓✓ Dibaca'
                        : msg.status === 'delivered'
                          ? '  ✓✓'
                          : '  ✓'
                      : ''}
                  </Text>
                </View>
              </View>
            );
          })
        ) : !error ? (
          <View style={styles.waitingDoctorBox}>
            <Text style={styles.waitingDoctorTitle}>Menunggu Balasan Ahli Gizi</Text>
            <Text style={styles.waitingDoctorSubtitle}>
              Tim Ahli Gizi kami sedang meninjau data nutrisi dan keluhan Anda. Pesan balasan akan muncul otomatis.
            </Text>
          </View>
        ) : null}
      </ScrollView>

      {statusMeta.isClosed ? (
        <View style={[styles.closedNotice, consultation.status === 'cancelled' && styles.cancelledNotice]}>
          <Feather
            name={consultation.status === 'cancelled' ? 'x-circle' : 'check-circle'}
            size={15}
            color={consultation.status === 'cancelled' ? Colors.textMuted : Colors.primary}
          />
          <Text
            style={[
              styles.closedNoticeText,
              consultation.status === 'cancelled' && styles.cancelledNoticeText,
            ]}
          >
            {consultation.status === 'cancelled'
              ? 'Konsultasi ini telah dibatalkan.'
              : 'Konsultasi ini telah diselesaikan oleh Ahli Gizi.'}
          </Text>
        </View>
      ) : (
        <View style={styles.inputBar}>
          <TextInput
            style={styles.textInput}
            placeholder="Balas pesan ahli gizi..."
            placeholderTextColor={Colors.textMuted}
            value={input}
            onChangeText={setInput}
            onFocus={() => setTimeout(() => scrollRef.current?.scrollToEnd({ animated: true }), 120)}
            autoCapitalize="sentences"
            maxLength={MAX_CONSULTATION_CHAT_LENGTH}
            multiline
          />
          <TouchableOpacity
            style={[styles.sendButton, (!input.trim() || sending) && styles.sendButtonDisabled]}
            onPress={handleSend}
            disabled={!input.trim() || sending}
            activeOpacity={0.85}
            accessibilityRole="button"
            accessibilityLabel="Kirim pesan ke ahli gizi"
          >
            <Feather name="send" size={18} color="#FFFFFF" />
          </TouchableOpacity>
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  roomHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingVertical: 10,
    backgroundColor: Colors.surfaceCard,
    borderBottomWidth: 1,
    borderBottomColor: Colors.border,
  },
  backBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: 44,
    gap: 6,
  },
  backBtnText: {
    fontSize: 14,
    fontFamily: Fonts.semiBold,
    color: Colors.text,
  },
  roomStatusRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  wsStatusPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 6,
    backgroundColor: Colors.surface,
  },
  wsDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  wsStatusText: {
    fontSize: 10,
    fontFamily: Fonts.medium,
    color: Colors.textSecondary,
  },
  roomBadge: {
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 6,
  },
  roomBadgeText: {
    fontSize: 11,
    fontFamily: Fonts.semiBold,
  },
  roomDoctorSub: {
    fontSize: 11,
    fontFamily: Fonts.semiBold,
    color: Colors.primary,
  },
  chatScroll: {
    flex: 1,
  },
  chatContent: {
    padding: 16,
    paddingBottom: 24,
  },
  initialCaseBox: {
    backgroundColor: Colors.primaryLight,
    borderRadius: 12,
    padding: 12,
    marginBottom: 14,
    gap: 6,
  },
  initialCaseTop: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  initialCaseTitle: {
    fontSize: 12,
    fontFamily: Fonts.semiBold,
    color: Colors.primary,
  },
  initialCaseMsg: {
    fontSize: 12,
    fontFamily: Fonts.regular,
    color: Colors.primaryDark,
    lineHeight: 18,
  },
  notesBox: {
    backgroundColor: Colors.infoContainer,
    borderWidth: 1,
    borderColor: Colors.infoBorder,
    borderRadius: 12,
    padding: 12,
    marginBottom: 14,
    gap: 6,
  },
  notesTitle: {
    fontSize: 12,
    fontFamily: Fonts.semiBold,
    color: Colors.info,
  },
  notesMsg: {
    fontSize: 13,
    fontFamily: Fonts.regular,
    color: '#1E3A8A',
    lineHeight: 19,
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
  avatarDoctor: {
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
  bubbleUser: {
    backgroundColor: Colors.primary,
    borderBottomRightRadius: 4,
  },
  bubbleDoctor: {
    backgroundColor: Colors.surfaceCard,
    borderWidth: 1,
    borderColor: Colors.primaryUi,
    borderBottomLeftRadius: 4,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 1 },
    shadowOpacity: 0.03,
    shadowRadius: 4,
    elevation: 1,
  },
  bubbleDoctorAuthor: {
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
  waitingDoctorBox: {
    backgroundColor: Colors.surfaceCard,
    borderRadius: 12,
    padding: 24,
    alignItems: 'center',
    gap: 6,
  },
  errorBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    backgroundColor: Colors.errorContainer,
    borderWidth: 1,
    borderColor: Colors.errorBorder,
    borderRadius: 12,
    paddingHorizontal: 14,
    paddingVertical: 10,
    marginBottom: 12,
  },
  errorText: {
    flex: 1,
    fontSize: 12,
    fontFamily: Fonts.medium,
    color: Colors.error,
  },
  retryBtn: {
    backgroundColor: Colors.error,
    paddingHorizontal: 14,
    minHeight: 44,
    justifyContent: 'center',
    borderRadius: 8,
  },
  retryBtnText: {
    color: '#FFFFFF',
    fontSize: 12,
    fontFamily: Fonts.semiBold,
  },
  waitingDoctorTitle: {
    fontSize: 15,
    fontFamily: Fonts.semiBold,
    color: Colors.text,
  },
  waitingDoctorSubtitle: {
    fontSize: 12,
    fontFamily: Fonts.regular,
    color: Colors.textMuted,
    textAlign: 'center',
    lineHeight: 18,
  },
  closedNotice: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    padding: 14,
    backgroundColor: Colors.primaryLight,
    borderTopWidth: 1,
    borderTopColor: Colors.primarySoft,
  },
  cancelledNotice: {
    backgroundColor: Colors.surfaceContainer,
    borderTopColor: Colors.border,
  },
  closedNoticeText: {
    fontSize: 13,
    fontFamily: Fonts.medium,
    color: Colors.primary,
  },
  cancelledNoticeText: {
    color: Colors.textMuted,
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
});
