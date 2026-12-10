import type { components } from './schema.gen';
import type { components as obs } from './observations.gen';

type S = components['schemas'];
export type Session = S['Session'];
export type CapabilityState = S['CapabilityState'];
export type Capabilities = S['Session']['capabilities'];
export type Device = S['Device'];
export type DeviceList = components['schemas']['DeviceList'];
export type Health = S['Health'];
export type LoginStarted = S['LoginStarted'];
export type LoginState = S['LoginState'];
export type ApiErrorBody = S['Error'];

export type Identity = S['Identity'];
export type IdentityList = S['IdentityList'];
export type Conversation = S['Conversation'];
export type ConversationList = S['ConversationList'];
export type Message = S['Message'];
export type MessageList = S['MessageList'];
export type Contact = S['Contact'];
export type ContactList = S['ContactList'];
export type Channel = S['Channel'];
export type ChannelList = S['ChannelList'];
// M5 (draft): contact writes, and the device writes they start.
export type ContactSource = S['ContactSource'];
export type ContactAdd = S['ContactAdd'];
export type ContactUpdate = S['ContactUpdate'];
export type ContactWrite = S['ContactWrite'];
export type DeviceWrite = S['DeviceWrite'];
// M8 (draft): device assignment offers made to the caller.
export type AssignmentOffer = S['AssignmentOffer'];
export type AssignmentOfferList = S['AssignmentOfferList'];
// M5 (draft): channel writes.
export type ChannelSource = S['ChannelSource'];
export type ChannelAdd = S['ChannelAdd'];
export type ChannelWrite = S['ChannelWrite'];
export type ChannelCatalogue = S['ChannelCatalogue'];
export type ChannelCatalogueEntry = S['ChannelCatalogueEntry'];
export type ChannelInvite = S['ChannelInvite'];
export type ChannelInviteRequest = S['ChannelInviteRequest'];
export type Target = S['Target'];
export type SendRequest = S['SendRequest'];
export type SendAttempt = S['SendAttempt'];
export type SendOptions = S['SendOptions'];
export type SendBudget = S['SendBudget'];
export type RegionScope = S['RegionScope'];
export type SendStatus = S['SendStatus'];
export type EventEnvelope = S['EventEnvelope'];

export type LeasePayload = S['LeasePayload'];
export type LeaseOperation = S['LeaseOperation'];
export type LeaseIssued = S['LeaseIssued'];
export type LeaseKey = S['LeaseKey'];
export type LeaseKeyList = S['LeaseKeyList'];
// M6 (draft): Web Push.
export type PushKey = S['PushKey'];
export type PushSubscriptionCreate = S['PushSubscriptionCreate'];
export type PushSubscriptionRecord = S['PushSubscription'];
export type PushSubscriptionList = S['PushSubscriptionList'];
export type PushPreferences = S['PushPreferences'];
export type PushPreferencesUpdate = S['PushPreferencesUpdate'];
export type PushPayload = S['PushPayload'];

// Live observation API (authorized projection), contracts/observations/v1.
export type Observer = obs['schemas']['Observer'];
export type ObserverList = obs['schemas']['ObserverList'];
export type ObserverLocation = obs['schemas']['Location'];
export type ObserverFreshness = obs['schemas']['Freshness'];
export type Reception = obs['schemas']['Reception'];
export type ObservationSnapshot = obs['schemas']['Snapshot'];
export type ObservationEvent = obs['schemas']['ObservationEvent'];
