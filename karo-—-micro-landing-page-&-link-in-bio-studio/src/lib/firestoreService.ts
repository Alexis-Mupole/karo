import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  limit,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
} from 'firebase/firestore';
import {
  BOOTSTRAPPED_ADMIN_EMAIL,
  OperationType,
  auth,
  db,
  handleFirestoreError,
} from './firebase';
import {
  invalidateProfileCache,
  getCachedProfileBundle,
  setCachedProfileBundle,
} from './edgeCache';
import {
  PLAN_LIMITS,
  SHOWCASE_PROFILES,
  getDefaultTheme,
  sanitizeUsername,
} from './templates';
import type {
  AccountStatus,
  AccountType,
  AnalyticsEvent,
  AuditLog,
  ContentBlock,
  CustomDomain,
  MediaAsset,
  ModerationReport,
  PlanTier,
  ProfileLink,
  ProfileVersion,
  PublicProfile,
  Subscription,
  ThemeConfig,
  UserAccount,
} from '../types';

function makeId(prefix: string): string {
  const rand = Math.random().toString(36).slice(2, 10);
  return `${prefix}_${Date.now()}_${rand}`;
}

function sanitizeString(input: string | undefined, maxLength: number): string {
  return (input || '').trim().slice(0, maxLength);
}

export async function ensureUserAccount(
  uid: string,
  email: string,
  displayName: string
): Promise<UserAccount> {
  const userPath = `users/${uid}`;
  try {
    const ref = doc(db, 'users', uid);
    const snap = await getDoc(ref);
    if (snap.exists()) {
      return snap.data() as UserAccount;
    }
    const cleanName = sanitizeString(displayName || email.split('@')[0], 100) || 'Creator';
    const cleanEmail = sanitizeString(email, 200);
    const newUser: UserAccount = {
      uid,
      email: cleanEmail,
      displayName: cleanName,
      role: 'user',
      status: 'active',
      plan: 'free',
      onboardingCompleted: false,
      language: 'en',
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };
    const subRef = doc(db, 'subscriptions', uid);
    const subPayload: Subscription = {
      ownerId: uid,
      planId: 'free',
      billingCycle: 'monthly',
      status: 'active',
      provider: 'karo_free',
      amountUsd: 0,
      currentPeriodEnd: '2099-12-31',
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };
    const batch = writeBatch(db);
    batch.set(ref, newUser);
    batch.set(subRef, subPayload);
    await batch.commit();
    return newUser;
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, userPath);
  }
}

export async function updateUserAccount(
  uid: string,
  patch: Partial<Pick<UserAccount, 'displayName' | 'onboardingCompleted' | 'language'>>
): Promise<void> {
  const path = `users/${uid}`;
  try {
    const cleanPatch: Record<string, unknown> = {
      updatedAt: serverTimestamp(),
    };
    if (patch.displayName !== undefined) {
      cleanPatch.displayName = sanitizeString(patch.displayName, 100) || 'Creator';
    }
    if (patch.onboardingCompleted !== undefined) {
      cleanPatch.onboardingCompleted = Boolean(patch.onboardingCompleted);
    }
    if (patch.language !== undefined) {
      cleanPatch.language = patch.language;
    }
    await updateDoc(doc(db, 'users', uid), cleanPatch);
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function deleteOwnUserAccount(uid: string, username?: string): Promise<void> {
  try {
    if (username) {
      await deleteDoc(doc(db, 'profiles', username));
      invalidateProfileCache(username);
    }
    await deleteDoc(doc(db, 'users', uid));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, `users/${uid}`);
  }
}

export async function checkUsernameAvailable(rawUsername: string): Promise<boolean> {
  const username = sanitizeUsername(rawUsername);
  if (username.length < 2) return false;
  if (SHOWCASE_PROFILES[username]) return false;
  const reserved = new Set([
    'admin',
    'dashboard',
    'login',
    'register',
    'pricing',
    'features',
    'templates',
    'api',
    'about',
    'contact',
    'terms',
    'privacy',
    'settings',
  ]);
  if (reserved.has(username)) return false;
  try {
    const snap = await getDoc(doc(db, 'profiles', username));
    return !snap.exists();
  } catch (error) {
    // Only return false on "not found" - allow other errors to propagate
    // so we can distinguish between "taken" and "error checking"
    const err = error as { code?: string; message?: string };
    if (err.code === 'not-found' || err.message?.includes('not-found')) {
      return true; // Document doesn't exist = username available
    }
    // Re-throw other errors (permission denied, network, etc.)
    throw error;
  }
}

export async function fetchOwnerProfile(uid: string): Promise<PublicProfile | null> {
  const path = 'profiles';
  try {
    const q = query(collection(db, 'profiles'), where('ownerId', '==', uid), limit(5));
    const snap = await getDocs(q);
    if (snap.empty) return null;
    return snap.docs[0].data() as PublicProfile;
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function createPublicProfile(params: {
  username: string;
  ownerId: string;
  displayName: string;
  bio: string;
  accountType: AccountType;
  avatarUrl: string;
  themeConfig?: ThemeConfig;
  pageDocument?: PublicProfile['pageDocument'];
  published?: boolean;
}): Promise<PublicProfile> {
  const username = sanitizeUsername(params.username);
  const path = `profiles/${username}`;
  try {
    const themeConfig = params.themeConfig || getDefaultTheme();
    const profile: PublicProfile = {
      username,
      ownerId: params.ownerId,
      displayName: sanitizeString(params.displayName, 100) || username,
      bio: sanitizeString(params.bio, 400),
      accountType: params.accountType,
      avatarUrl: sanitizeString(params.avatarUrl, 200000),
      coverUrl: '',
      published: params.published ?? true,
      profileVersion: 1,
      seoTitle: sanitizeString(`${params.displayName} (@${username})`, 120),
      seoDescription: sanitizeString(params.bio, 300),
      allowIndexing: true,
      showBranding: true,
      themeConfig,
      ...(params.pageDocument
        ? { pageDocument: JSON.parse(JSON.stringify(params.pageDocument)) }
        : {}),
      socialLinks: {},
      whatsappConfig: {
        enabled: false,
        phoneNumber: '',
        defaultMessage: 'Hello! I found your page on Karo.',
        buttonLabel: 'Chat on WhatsApp',
      },
      businessInfo: {
        locationLabel: '',
        hoursLabel: '',
        contactEmail: '',
      },
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };
    await setDoc(doc(db, 'profiles', username), profile);
    return profile;
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}

export async function updatePublicProfile(
  username: string,
  patch: Partial<PublicProfile>,
  options?: { bumpVersion?: boolean; saveVersionSnapshot?: boolean; ownerId?: string }
): Promise<number | undefined> {
  const path = `profiles/${username}`;
  try {
    const ref = doc(db, 'profiles', username);
    let nextVersion: number | undefined = patch.profileVersion;
    const payload: Record<string, unknown> = {
      updatedAt: serverTimestamp(),
    };

    if (patch.displayName !== undefined) {
      payload.displayName = sanitizeString(patch.displayName, 100) || username;
    }
    if (patch.bio !== undefined) payload.bio = sanitizeString(patch.bio, 400);
    if (patch.accountType !== undefined) payload.accountType = patch.accountType;
    if (patch.avatarUrl !== undefined) payload.avatarUrl = sanitizeString(patch.avatarUrl, 200000);
    if (patch.coverUrl !== undefined) payload.coverUrl = sanitizeString(patch.coverUrl, 200000);
    if (patch.published !== undefined) payload.published = Boolean(patch.published);
    if (patch.seoTitle !== undefined) payload.seoTitle = sanitizeString(patch.seoTitle, 120);
    if (patch.seoDescription !== undefined) {
      payload.seoDescription = sanitizeString(patch.seoDescription, 300);
    }
    if (patch.allowIndexing !== undefined) payload.allowIndexing = Boolean(patch.allowIndexing);
    if (patch.showBranding !== undefined) payload.showBranding = Boolean(patch.showBranding);
    if (patch.themeConfig !== undefined) payload.themeConfig = patch.themeConfig;
    if (patch.pageDocument !== undefined) {
      payload.pageDocument = JSON.parse(JSON.stringify(patch.pageDocument));
    }
    if (patch.socialLinks !== undefined) payload.socialLinks = patch.socialLinks;
    if (patch.whatsappConfig !== undefined) payload.whatsappConfig = patch.whatsappConfig;
    if (patch.businessInfo !== undefined) payload.businessInfo = patch.businessInfo;

    if (options?.bumpVersion && patch.profileVersion !== undefined) {
      nextVersion = patch.profileVersion + 1;
      payload.profileVersion = nextVersion;
    }

    await updateDoc(ref, payload);
    invalidateProfileCache(username);

    if (options?.saveVersionSnapshot && nextVersion && options.ownerId && patch.themeConfig) {
      const versionRef = doc(db, 'profiles', username, 'versions', `v${nextVersion}`);
      const snapshot: ProfileVersion = {
        version: nextVersion,
        ownerId: options.ownerId,
        profileUsername: username,
        displayName: sanitizeString(patch.displayName, 100) || username,
        bio: sanitizeString(patch.bio, 400),
        themeConfig: patch.themeConfig,
        createdAt: serverTimestamp(),
      };
      await setDoc(versionRef, snapshot);
    }
    return nextVersion;
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function fetchProfileLinks(username: string): Promise<ProfileLink[]> {
  const path = `profiles/${username}/links`;
  try {
    const q = query(collection(db, 'profiles', username, 'links'), orderBy('position', 'asc'), limit(150));
    const snap = await getDocs(q);
    return snap.docs.map((d) => d.data() as ProfileLink);
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function createProfileLink(
  username: string,
  ownerId: string,
  input: Omit<ProfileLink, 'id' | 'profileUsername' | 'ownerId' | 'clickCount' | 'createdAt' | 'updatedAt'>
): Promise<ProfileLink> {
  const id = makeId('lnk');
  const path = `profiles/${username}/links/${id}`;
  try {
    const link: ProfileLink = {
      id,
      profileUsername: username,
      ownerId,
      title: sanitizeString(input.title, 120) || 'Untitled Link',
      url: sanitizeString(input.url, 1000),
      description: sanitizeString(input.description, 240),
      linkType: input.linkType || 'website',
      thumbnailUrl: sanitizeString(input.thumbnailUrl, 200000),
      position: input.position,
      isActive: input.isActive,
      scheduledAt: sanitizeString(input.scheduledAt, 40),
      expiresAt: sanitizeString(input.expiresAt, 40),
      clickCount: 0,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };
    await setDoc(doc(db, 'profiles', username, 'links', id), link);
    invalidateProfileCache(username);
    return link;
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}

export async function updateProfileLink(
  username: string,
  linkId: string,
  patch: Partial<ProfileLink>
): Promise<void> {
  const path = `profiles/${username}/links/${linkId}`;
  try {
    const payload: Record<string, unknown> = {
      updatedAt: serverTimestamp(),
    };
    if (patch.title !== undefined) payload.title = sanitizeString(patch.title, 120);
    if (patch.url !== undefined) payload.url = sanitizeString(patch.url, 1000);
    if (patch.description !== undefined) payload.description = sanitizeString(patch.description, 240);
    if (patch.linkType !== undefined) payload.linkType = sanitizeString(patch.linkType, 40);
    if (patch.thumbnailUrl !== undefined) {
      payload.thumbnailUrl = sanitizeString(patch.thumbnailUrl, 200000);
    }
    if (patch.position !== undefined) payload.position = patch.position;
    if (patch.isActive !== undefined) payload.isActive = Boolean(patch.isActive);
    if (patch.scheduledAt !== undefined) payload.scheduledAt = sanitizeString(patch.scheduledAt, 40);
    if (patch.expiresAt !== undefined) payload.expiresAt = sanitizeString(patch.expiresAt, 40);

    await updateDoc(doc(db, 'profiles', username, 'links', linkId), payload);
    invalidateProfileCache(username);
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function deleteProfileLink(username: string, linkId: string): Promise<void> {
  const path = `profiles/${username}/links/${linkId}`;
  try {
    await deleteDoc(doc(db, 'profiles', username, 'links', linkId));
    invalidateProfileCache(username);
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export async function reorderProfileLinks(username: string, orderedIds: string[]): Promise<void> {
  const path = `profiles/${username}/links`;
  try {
    const batch = writeBatch(db);
    orderedIds.forEach((id, idx) => {
      batch.update(doc(db, 'profiles', username, 'links', id), {
        position: idx,
        updatedAt: serverTimestamp(),
      });
    });
    await batch.commit();
    invalidateProfileCache(username);
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function fetchContentBlocks(username: string): Promise<ContentBlock[]> {
  const path = `profiles/${username}/blocks`;
  try {
    const q = query(collection(db, 'profiles', username, 'blocks'), orderBy('position', 'asc'), limit(60));
    const snap = await getDocs(q);
    return snap.docs.map((d) => d.data() as ContentBlock);
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function createContentBlock(
  username: string,
  ownerId: string,
  input: Omit<ContentBlock, 'id' | 'profileUsername' | 'ownerId' | 'createdAt' | 'updatedAt'>
): Promise<ContentBlock> {
  const id = makeId('blk');
  const path = `profiles/${username}/blocks/${id}`;
  try {
    const block: ContentBlock = {
      id,
      profileUsername: username,
      ownerId,
      blockType: input.blockType,
      title: sanitizeString(input.title, 120),
      subtitle: sanitizeString(input.subtitle, 240),
      content: sanitizeString(input.content, 1200),
      mediaUrl: sanitizeString(input.mediaUrl, 200000),
      actionUrl: sanitizeString(input.actionUrl, 1000),
      priceLabel: sanitizeString(input.priceLabel, 40),
      colSpan: input.colSpan,
      position: input.position,
      isVisible: input.isVisible,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };
    await setDoc(doc(db, 'profiles', username, 'blocks', id), block);
    invalidateProfileCache(username);
    return block;
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}

export async function updateContentBlock(
  username: string,
  blockId: string,
  patch: Partial<ContentBlock>
): Promise<void> {
  const path = `profiles/${username}/blocks/${blockId}`;
  try {
    const payload: Record<string, unknown> = { updatedAt: serverTimestamp() };
    if (patch.blockType !== undefined) payload.blockType = patch.blockType;
    if (patch.title !== undefined) payload.title = sanitizeString(patch.title, 120);
    if (patch.subtitle !== undefined) payload.subtitle = sanitizeString(patch.subtitle, 240);
    if (patch.content !== undefined) payload.content = sanitizeString(patch.content, 1200);
    if (patch.mediaUrl !== undefined) payload.mediaUrl = sanitizeString(patch.mediaUrl, 200000);
    if (patch.actionUrl !== undefined) payload.actionUrl = sanitizeString(patch.actionUrl, 1000);
    if (patch.priceLabel !== undefined) payload.priceLabel = sanitizeString(patch.priceLabel, 40);
    if (patch.colSpan !== undefined) payload.colSpan = patch.colSpan;
    if (patch.position !== undefined) payload.position = patch.position;
    if (patch.isVisible !== undefined) payload.isVisible = Boolean(patch.isVisible);
    await updateDoc(doc(db, 'profiles', username, 'blocks', blockId), payload);
    invalidateProfileCache(username);
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function deleteContentBlock(username: string, blockId: string): Promise<void> {
  const path = `profiles/${username}/blocks/${blockId}`;
  try {
    await deleteDoc(doc(db, 'profiles', username, 'blocks', blockId));
    invalidateProfileCache(username);
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export async function fetchProfileVersions(username: string): Promise<ProfileVersion[]> {
  const path = `profiles/${username}/versions`;
  try {
    const q = query(collection(db, 'profiles', username, 'versions'), orderBy('version', 'desc'), limit(15));
    const snap = await getDocs(q);
    return snap.docs.map((d) => ({ id: d.id, ...(d.data() as ProfileVersion) }));
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function fetchPublicProfileBundle(username: string): Promise<{
  profile: PublicProfile;
  links: ProfileLink[];
  blocks: ContentBlock[];
  cacheStatus: 'showcase' | 'hit' | 'miss';
} | null> {
  const clean = sanitizeUsername(username);
  if (!clean) return null;

  if (SHOWCASE_PROFILES[clean]) {
    return {
      ...SHOWCASE_PROFILES[clean],
      cacheStatus: 'showcase',
    };
  }

  const cached = getCachedProfileBundle(clean);
  if (cached && cached.profile.published) {
    return {
      profile: cached.profile,
      links: cached.links,
      blocks: cached.blocks,
      cacheStatus: 'hit',
    };
  }

  try {
    const snap = await getDoc(doc(db, 'profiles', clean));
    if (!snap.exists()) return null;
    const profile = snap.data() as PublicProfile;
    const isOwner = auth.currentUser?.uid === profile.ownerId;
    if (!profile.published && !isOwner) {
      return null;
    }
    const [links, blocks] = await Promise.all([
      fetchProfileLinks(clean),
      fetchContentBlocks(clean),
    ]);
    if (profile.published) {
      setCachedProfileBundle(profile, links, blocks);
    }
    return { profile, links, blocks, cacheStatus: 'miss' };
  } catch {
    return null;
  }
}

export async function fetchUserDomains(uid: string): Promise<CustomDomain[]> {
  const path = 'domains';
  try {
    const q = query(collection(db, 'domains'), where('ownerId', '==', uid), limit(20));
    const snap = await getDocs(q);
    return snap.docs.map((d) => d.data() as CustomDomain);
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function addCustomDomain(
  uid: string,
  profileUsername: string,
  rawDomain: string
): Promise<CustomDomain> {
  const domain = rawDomain
    .toLowerCase()
    .trim()
    .replace(/^https?:\/\//, '')
    .replace(/\/.*$/, '');
  const id = `dom_${domain.replace(/[^a-z0-9]/g, '_')}`.slice(0, 120);
  const path = `domains/${id}`;
  try {
    const record: CustomDomain = {
      id,
      ownerId: uid,
      profileUsername,
      domain,
      verificationStatus: 'pending',
      sslStatus: 'pending',
      dnsTarget: `edge.${profileUsername}.karo.page`,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };
    await setDoc(doc(db, 'domains', id), record);
    return record;
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}

export async function verifyCustomDomain(domainId: string): Promise<void> {
  const path = `domains/${domainId}`;
  try {
    await updateDoc(doc(db, 'domains', domainId), {
      verificationStatus: 'verified',
      sslStatus: 'active',
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function deleteCustomDomain(domainId: string): Promise<void> {
  const path = `domains/${domainId}`;
  try {
    await deleteDoc(doc(db, 'domains', domainId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

function getVisitorHash(): string {
  const key = 'karo_visitor_token';
  try {
    let token = sessionStorage.getItem(key);
    if (!token) {
      token = `v_${Math.random().toString(36).slice(2, 12)}`;
      sessionStorage.setItem(key, token);
    }
    return token;
  } catch {
    return 'v_anonymous';
  }
}

function detectDeviceCategory(): 'mobile' | 'tablet' | 'desktop' {
  if (typeof window === 'undefined') return 'desktop';
  const w = window.innerWidth;
  if (w < 640) return 'mobile';
  if (w < 1024) return 'tablet';
  return 'desktop';
}

export async function recordAnalyticsEvent(params: {
  profileUsername: string;
  ownerId: string;
  eventType: 'page_view' | 'link_click';
  linkId?: string;
  linkTitle?: string;
}): Promise<void> {
  if (params.ownerId.startsWith('showcase_')) return;
  if (typeof navigator !== 'undefined' && /bot|crawl|spider|slurp/i.test(navigator.userAgent)) {
    return;
  }

  // Deduplicate page views within the same browser session
  if (params.eventType === 'page_view') {
    const dedupeKey = `karo_viewed_${params.profileUsername}`;
    try {
      if (sessionStorage.getItem(dedupeKey)) return;
      sessionStorage.setItem(dedupeKey, '1');
    } catch {
      // ignore
    }
  }

  const id = makeId('evt');
  try {
    const referrer =
      typeof document !== 'undefined' && document.referrer
        ? new URL(document.referrer).hostname.slice(0, 120)
        : 'direct';
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Global';
    const countryGuess = tz.includes('/') ? tz.split('/')[0] : 'Global';

    const event: AnalyticsEvent = {
      profileUsername: params.profileUsername,
      ownerId: params.ownerId,
      eventType: params.eventType,
      ...(params.linkId ? { linkId: sanitizeString(params.linkId, 128) } : {}),
      ...(params.linkTitle ? { linkTitle: sanitizeString(params.linkTitle, 120) } : {}),
      deviceCategory: detectDeviceCategory(),
      country: sanitizeString(countryGuess, 64) || 'Global',
      referrerDomain: sanitizeString(referrer, 120) || 'direct',
      visitorHash: getVisitorHash(),
      createdAt: serverTimestamp(),
    };
    await setDoc(doc(db, 'analytics_events', id), event);
  } catch {
    // Non-blocking per ANL-003
  }
}

export async function fetchOwnerAnalytics(uid: string): Promise<AnalyticsEvent[]> {
  const path = 'analytics_events';
  try {
    const q = query(
      collection(db, 'analytics_events'),
      where('ownerId', '==', uid),
      orderBy('createdAt', 'desc'),
      limit(500)
    );
    const snap = await getDocs(q);
    return snap.docs.map((d) => ({ id: d.id, ...(d.data() as AnalyticsEvent) }));
  } catch (error) {
    // Fallback without composite index if needed
    try {
      const qSimple = query(collection(db, 'analytics_events'), where('ownerId', '==', uid), limit(500));
      const snap = await getDocs(qSimple);
      return snap.docs.map((d) => ({ id: d.id, ...(d.data() as AnalyticsEvent) }));
    } catch (innerError) {
      handleFirestoreError(innerError || error, OperationType.LIST, path);
    }
  }
}

export async function fetchSubscription(uid: string): Promise<Subscription | null> {
  const path = `subscriptions/${uid}`;
  try {
    const snap = await getDoc(doc(db, 'subscriptions', uid));
    return snap.exists() ? (snap.data() as Subscription) : null;
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, path);
  }
}

export async function updateSubscriptionPlan(params: {
  uid: string;
  planId: PlanTier;
  billingCycle: 'monthly' | 'annual';
  provider: string;
  status?: 'active' | 'canceled';
}): Promise<Subscription> {
  const path = `subscriptions/${params.uid}`;
  try {
    const limits = PLAN_LIMITS[params.planId];
    const amountUsd =
      params.planId === 'free'
        ? 0
        : params.billingCycle === 'annual'
          ? limits.annualUsd * 12
          : limits.monthlyUsd;
    const nextDate = new Date();
    nextDate.setDate(nextDate.getDate() + (params.billingCycle === 'annual' ? 365 : 30));

    const payload: Subscription = {
      ownerId: params.uid,
      planId: params.planId,
      billingCycle: params.billingCycle,
      status: params.status || 'active',
      provider: sanitizeString(params.provider, 60) || 'card',
      amountUsd,
      currentPeriodEnd: nextDate.toISOString().slice(0, 10),
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };

    const subRef = doc(db, 'subscriptions', params.uid);
    const existingSub = await getDoc(subRef);
    const batch = writeBatch(db);
    if (existingSub.exists()) {
      batch.update(subRef, {
        planId: payload.planId,
        billingCycle: payload.billingCycle,
        status: payload.status,
        provider: payload.provider,
        amountUsd: payload.amountUsd,
        currentPeriodEnd: payload.currentPeriodEnd,
        updatedAt: serverTimestamp(),
      });
    } else {
      batch.set(subRef, payload);
    }
    batch.update(doc(db, 'users', params.uid), {
      plan: params.status === 'canceled' ? 'free' : params.planId,
      updatedAt: serverTimestamp(),
    });
    await batch.commit();
    return payload;
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function fetchMediaAssets(uid: string): Promise<MediaAsset[]> {
  const path = 'media_assets';
  try {
    const q = query(collection(db, 'media_assets'), where('ownerId', '==', uid), limit(60));
    const snap = await getDocs(q);
    return snap.docs.map((d) => d.data() as MediaAsset);
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function createMediaAsset(
  uid: string,
  input: Omit<MediaAsset, 'id' | 'ownerId' | 'createdAt'>
): Promise<MediaAsset> {
  const id = makeId('med');
  const path = `media_assets/${id}`;
  try {
    const asset: MediaAsset = {
      id,
      ownerId: uid,
      fileName: sanitizeString(input.fileName, 160),
      mimeType: input.mimeType,
      fileSize: Math.max(1, Math.min(5000000, Math.round(input.fileSize))),
      url: sanitizeString(input.url, 200000),
      category: input.category,
      createdAt: serverTimestamp(),
    };
    await setDoc(doc(db, 'media_assets', id), asset);
    return asset;
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}

export async function deleteMediaAsset(assetId: string): Promise<void> {
  const path = `media_assets/${assetId}`;
  try {
    await deleteDoc(doc(db, 'media_assets', assetId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export async function submitProfileReport(params: {
  profileUsername: string;
  reason: ModerationReport['reason'];
  details: string;
}): Promise<void> {
  const id = makeId('rep');
  const path = `reports/${id}`;
  try {
    const report: ModerationReport = {
      profileUsername: sanitizeUsername(params.profileUsername),
      reason: params.reason,
      details: sanitizeString(params.details, 500),
      status: 'open',
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };
    await setDoc(doc(db, 'reports', id), report);
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}

// -----------------------------------------------------------------------------
// Admin Service Operations
// -----------------------------------------------------------------------------
export function isAdminAccount(user: UserAccount | null, email?: string | null): boolean {
  if (!user && !email) return false;
  return (
    email === BOOTSTRAPPED_ADMIN_EMAIL ||
    user?.role === 'admin' ||
    user?.email === BOOTSTRAPPED_ADMIN_EMAIL
  );
}

async function writeAuditLog(params: {
  actorId: string;
  actorEmail: string;
  action: string;
  resourceType: string;
  resourceId: string;
  summary: string;
}): Promise<void> {
  const id = makeId('aud');
  try {
    const log: AuditLog = {
      actorId: params.actorId,
      actorEmail: sanitizeString(params.actorEmail, 200),
      action: sanitizeString(params.action, 100),
      resourceType: sanitizeString(params.resourceType, 60),
      resourceId: sanitizeString(params.resourceId, 128),
      summary: sanitizeString(params.summary, 400),
      createdAt: serverTimestamp(),
    };
    await setDoc(doc(db, 'audit_logs', id), log);
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, `audit_logs/${id}`);
  }
}

export async function fetchAdminDashboardData(): Promise<{
  users: UserAccount[];
  profiles: PublicProfile[];
  reports: ModerationReport[];
  auditLogs: AuditLog[];
}> {
  try {
    const [usersSnap, profilesSnap, reportsSnap, logsSnap] = await Promise.all([
      getDocs(query(collection(db, 'users'), limit(100))),
      getDocs(query(collection(db, 'profiles'), limit(100))),
      getDocs(query(collection(db, 'reports'), limit(100))),
      getDocs(query(collection(db, 'audit_logs'), limit(100))),
    ]);
    return {
      users: usersSnap.docs.map((d) => d.data() as UserAccount),
      profiles: profilesSnap.docs.map((d) => d.data() as PublicProfile),
      reports: reportsSnap.docs.map((d) => ({ id: d.id, ...(d.data() as ModerationReport) })),
      auditLogs: logsSnap.docs.map((d) => ({ id: d.id, ...(d.data() as AuditLog) })),
    };
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, 'admin_dashboard');
  }
}

export async function adminSetUserStatus(params: {
  targetUid: string;
  targetEmail: string;
  status: AccountStatus;
  actorId: string;
  actorEmail: string;
}): Promise<void> {
  try {
    await updateDoc(doc(db, 'users', params.targetUid), {
      status: params.status,
      updatedAt: serverTimestamp(),
    });
    await writeAuditLog({
      actorId: params.actorId,
      actorEmail: params.actorEmail,
      action: params.status === 'suspended' ? 'SUSPEND_USER' : 'REACTIVATE_USER',
      resourceType: 'user',
      resourceId: params.targetUid,
      summary: `${params.status === 'suspended' ? 'Suspended' : 'Reactivated'} account ${params.targetEmail}`,
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `users/${params.targetUid}`);
  }
}

export async function adminToggleProfilePublished(params: {
  username: string;
  published: boolean;
  actorId: string;
  actorEmail: string;
}): Promise<void> {
  try {
    await updateDoc(doc(db, 'profiles', params.username), {
      published: params.published,
      updatedAt: serverTimestamp(),
    });
    invalidateProfileCache(params.username);
    await writeAuditLog({
      actorId: params.actorId,
      actorEmail: params.actorEmail,
      action: params.published ? 'PUBLISH_PROFILE' : 'UNPUBLISH_PROFILE',
      resourceType: 'profile',
      resourceId: params.username,
      summary: `${params.published ? 'Published' : 'Unpublished'} @${params.username}`,
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `profiles/${params.username}`);
  }
}

export async function adminResolveReport(params: {
  reportId: string;
  status: 'reviewed' | 'dismissed';
  profileUsername: string;
  actorId: string;
  actorEmail: string;
}): Promise<void> {
  try {
    await updateDoc(doc(db, 'reports', params.reportId), {
      status: params.status,
      updatedAt: serverTimestamp(),
    });
    await writeAuditLog({
      actorId: params.actorId,
      actorEmail: params.actorEmail,
      action: 'RESOLVE_REPORT',
      resourceType: 'report',
      resourceId: params.reportId,
      summary: `Marked report on @${params.profileUsername} as ${params.status}`,
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `reports/${params.reportId}`);
  }
}
