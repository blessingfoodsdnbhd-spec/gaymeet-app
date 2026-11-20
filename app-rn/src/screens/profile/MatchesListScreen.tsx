import React, { useMemo } from 'react';
import {
  View,
  Text,
  FlatList,
  ActivityIndicator,
  Pressable,
  StyleSheet,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { ChevronLeft } from 'lucide-react-native';
import { useTranslation } from 'react-i18next';
import { useNavigation } from '@react-navigation/native';
import { useQuery } from '@tanstack/react-query';

import { useTheme } from '../../theme/ThemeProvider';
import { Avatar } from '../../components/Avatar';
import { Button } from '../../components/Button';
import { EmptyState } from '../../components/EmptyState';
import { NameWithBadge } from '../../components/NameWithBadge';
import { SortChipRow } from '../../components/SortChipRow';
import { sortList } from '../../utils/listSort';
import { useListSortPrefs } from '../../store/listSortPrefs';
import { getConversations, type ChatThread } from '../../api/chats';
import { shortTime } from '../../utils/time';
import { computeAge } from '../../utils/zodiac';
import { presenceFrom } from '../../utils/lastActive';
import { distanceBucketLabel } from '../../utils/distanceBucket';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import type { RootStackParamList } from '../../navigation/types';

type Nav = NativeStackNavigationProp<RootStackParamList>;

function idxFor(id: string) {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0;
  return h % 10;
}

/**
 * "Matches" — list of users the current user has matched with. Reuses
 * /api/conversations for the data (which already resolves the OTHER user
 * per thread and includes matchedAt), but filters to source === 'match'
 * to exclude one-sided DMs.
 *
 * Tap a row → ChatDetail.
 */
export function MatchesListScreen() {
  const theme = useTheme();
  const { t } = useTranslation();
  const nav = useNavigation<Nav>();

  const threadsQ = useQuery({
    queryKey: ['chats', 'list'],
    queryFn: getConversations,
    staleTime: 30_000,
  });

  const matches = useMemo(
    () => (threadsQ.data ?? []).filter((t) => t.source === 'match'),
    [threadsQ.data],
  );

  const sortKey = useListSortPrefs((s) => s.sort.matches);
  const setSort = useListSortPrefs((s) => s.setSort);
  const sortOptions = [
    { key: 'recent', label: t('sort.matchTime') },
    { key: 'distance', label: t('sort.distance') },
    { key: 'age', label: t('sort.age') },
    { key: 'active', label: t('sort.active') },
  ];
  const sorted = useMemo(
    () =>
      sortList(matches, sortKey, {
        distanceM: (m) => m.user.distanceM,
        dob: (m) => m.user.dob,
        lastActive: (m) => m.user.lastActiveAt,
      }),
    [matches, sortKey],
  );

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: theme.colors.bg }} edges={['top', 'left', 'right']}>
      <View style={[styles.header, { borderBottomColor: theme.colors.line }]}>
        <Pressable onPress={() => nav.goBack()} hitSlop={8}>
          <ChevronLeft size={26} color={theme.colors.text} />
        </Pressable>
        <Text style={{ marginLeft: 8, fontSize: 16, fontWeight: '600', color: theme.colors.text }}>
          {t('profile.stats.matches')}
        </Text>
      </View>

      {threadsQ.isLoading ? (
        <View style={styles.centerFill}>
          <ActivityIndicator color={theme.colors.primary} />
        </View>
      ) : threadsQ.isError ? (
        <View style={styles.centerFill}>
          <Text style={{ color: theme.colors.muted, marginBottom: 12 }}>
            {t('moments.loadFailed')}
          </Text>
          <Button label={t('common.retry')} variant="soft" onPress={() => threadsQ.refetch()} />
        </View>
      ) : (
        <FlatList
          data={sorted}
          keyExtractor={(m) => m.matchId}
          ListHeaderComponent={
            <SortChipRow options={sortOptions} active={sortKey} onChange={(k) => setSort('matches', k as any)} />
          }
          contentContainerStyle={{ paddingVertical: 4 }}
          ItemSeparatorComponent={() => (
            <View
              style={{
                height: StyleSheet.hairlineWidth,
                backgroundColor: theme.colors.line,
                marginLeft: 76,
              }}
            />
          )}
          renderItem={({ item }) => (
            <MatchRow
              thread={item}
              onPress={() => nav.navigate('UserDetail', { userId: item.user.id })}
            />
          )}
          ListEmptyComponent={
            <EmptyState
              emoji="💞"
              title={t('empty.matches.title')}
              subtitle={t('empty.matches.subtitle')}
              primaryLabel={t('empty.matches.cta')}
              onPrimary={() => nav.navigate('Main', { screen: 'Discover' })}
              secondaryLabel={t('empty.matches.cta2')}
              onSecondary={() => nav.navigate('Main', { screen: 'WorldChat' })}
            />
          }
        />
      )}
    </SafeAreaView>
  );
}

function MatchRow({ thread, onPress }: { thread: ChatThread; onPress: () => void }) {
  const theme = useTheme();
  const { t } = useTranslation();
  return (
    <Pressable
      onPress={onPress}
      style={({ pressed }) => ({
        flexDirection: 'row',
        alignItems: 'center',
        gap: 12,
        paddingHorizontal: 20,
        paddingVertical: 12,
        opacity: pressed ? 0.7 : 1,
      })}
    >
      <Avatar
        name={thread.user.nickname}
        uri={thread.user.avatarUrl}
        avatarIdx={idxFor(thread.user.id)}
        size={48}
        showOnline={thread.user.isOnline}
      />
      <View style={{ flex: 1 }}>
        <NameWithBadge
          name={thread.user.nickname}
          official={thread.user.isOfficial}
          verified={thread.user.isVerified}
          premium={thread.user.isPremium}
          badgeSize={14}
          textStyle={{ fontSize: 15, fontWeight: '600', color: theme.colors.text }}
        />
        {(() => {
          // Subline like discover cards: age · distance · presence.
          const age = computeAge(thread.user.dob);
          const p = presenceFrom(t, thread.user.lastActiveAt, thread.user.isOnline);
          const parts: string[] = [];
          if (age != null) parts.push(String(age));
          // Coarse bucket only (Apple 5.1.2(i)) — see utils/distanceBucket.
          const dist = distanceBucketLabel(t, thread.user.distanceBucket, thread.user.distance);
          if (dist) parts.push(dist);
          if (p) parts.push(p.text);
          if (parts.length === 0) return null;
          return (
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 5, marginTop: 2 }}>
              {p?.online && (
                <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: theme.colors.online }} />
              )}
              <Text style={{ fontSize: 12, color: theme.colors.muted }}>{parts.join(' · ')}</Text>
            </View>
          );
        })()}
        <Text style={{ fontSize: 11.5, color: theme.colors.muted, marginTop: 2 }}>
          {t('profile.matchesList.matchedAt', { date: shortTime(thread.matchedAt) })}
        </Text>
      </View>
      {thread.unreadCount > 0 && (
        <View
          style={{
            minWidth: 20,
            height: 20,
            borderRadius: 10,
            paddingHorizontal: 6,
            backgroundColor: theme.colors.primary,
            alignItems: 'center',
            justifyContent: 'center',
          }}
        >
          <Text style={{ color: '#FFFFFF', fontSize: 11, fontWeight: '700' }}>
            {thread.unreadCount}
          </Text>
        </View>
      )}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  centerFill: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingTop: 60,
    paddingHorizontal: 28,
  },
});
