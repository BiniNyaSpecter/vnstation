import type { GameLauncher, LibraryRepository, MetadataApi, PreferencesRepository, SocialApi, SteamApi, StoreApi, UpdaterApi } from '@shared/contracts'
import { createSampleSnapshot } from '@shared/sampleLibrary'
import { LocalStoragePreferences } from '@renderer/lib/prefs'
import { bridge } from './bridge'
import { InMemoryLibraryRepository } from './inMemoryLibraryRepository'
import { StubGameLauncher } from './stubGameLauncher'
import { unavailableMetadata } from './unavailableMetadata'
import { unavailableSocial } from './unavailableSocial'
import { unavailableSteam } from './unavailableSteam'
import { unavailableStore } from './unavailableStore'
import { unavailableUpdater } from './unavailableUpdater'

function createResilientSocialService(socialBridge: SocialApi): SocialApi {
  return {
    ...socialBridge,
    getState: () => socialBridge.getState(),
    register: (input) => socialBridge.register(input),
    login: (input) => socialBridge.login(input),
    logout: () => socialBridge.logout(),
    requestPasswordReset: (email) => socialBridge.requestPasswordReset(email),
    resetPassword: async (input) => {
      if (typeof socialBridge.resetPassword === 'function') {
        return socialBridge.resetPassword(input)
      }
      throw new Error('Please restart VNStation to complete password reset.')
    },
    deleteAccount: () => socialBridge.deleteAccount(),
    updateProfile: (patch) => socialBridge.updateProfile(patch),
    getProfileView: (targetUserId, viewAs) =>
      socialBridge.getProfileView(targetUserId, viewAs),
    lookupFriendCode: (code) => socialBridge.lookupFriendCode(code),
    sendFriendRequest: (friendCode) => socialBridge.sendFriendRequest(friendCode),
    respondFriendRequest: (friendshipId, action) =>
      socialBridge.respondFriendRequest(friendshipId, action),
    removeFriend: (friendUserId) => socialBridge.removeFriend(friendUserId),
    blockUser: (targetUserId) => socialBridge.blockUser(targetUserId),
    unblockUser: (targetUserId) => socialBridge.unblockUser(targetUserId),
    openDirectConversation: (friendUserId) =>
      socialBridge.openDirectConversation(friendUserId),
    listMessages: (conversationId, options) =>
      socialBridge.listMessages(conversationId, options),
    sendMessage: (input) => socialBridge.sendMessage(input),
    markConversationRead: (conversationId) =>
      socialBridge.markConversationRead(conversationId),
    setConversationMuted: (conversationId, muted) =>
      socialBridge.setConversationMuted(conversationId, muted),
    setConversationHidden: (conversationId, hidden) =>
      socialBridge.setConversationHidden(conversationId, hidden),
    clearConversationHistory: (conversationId) =>
      socialBridge.clearConversationHistory(conversationId),
    reportAbuse: (input) => socialBridge.reportAbuse(input),
    configureBackend: (input) => socialBridge.configureBackend(input),
    subscribe: (listener) => socialBridge.subscribe(listener)
  }
}

/**
 * Composition root for side-effectful services. In Electron the library, metadata,
 * launcher and settings are backed by the main process over IPC; in a plain browser
 * they fall back to in-memory sample data so the interface can still be developed.
 */
export const services: {
  library: LibraryRepository
  metadata: MetadataApi
  steam: SteamApi
  store: StoreApi
  social: SocialApi
  launcher: GameLauncher
  preferences: PreferencesRepository
  updater: UpdaterApi
} = bridge
  ? {
      library: bridge.library,
      metadata: bridge.metadata,
      steam: bridge.steam,
      store: bridge.store ?? unavailableStore,
      social: createResilientSocialService(bridge.social),
      launcher: bridge.launcher,
      preferences: bridge.settings,
      updater: bridge.updater ?? unavailableUpdater
    }
  : {
      library: new InMemoryLibraryRepository(createSampleSnapshot()),
      metadata: unavailableMetadata,
      steam: unavailableSteam,
      store: unavailableStore,
      social: unavailableSocial,
      launcher: new StubGameLauncher(),
      preferences: new LocalStoragePreferences(),
      updater: unavailableUpdater
    }
