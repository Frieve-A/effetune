#import "CastOutput.h"
#import <GoogleCast/GoogleCast.h>

@interface CastOutput () <GCKSessionManagerListener, GCKRequestDelegate, GCKCastDeviceStatusListener>
@property(nonatomic, copy) NSString *identifier;
@property(nonatomic, copy) NSURL *stream;
@property(nonatomic, copy) void (^completion)(BOOL);
@property(nonatomic, strong) GCKRequest *load;
@property(nonatomic, strong) GCKRequest *poll;
@property(nonatomic, copy) void (^positionReply)(double);
@property(nonatomic) NSTimeInterval pollTime;
@property(nonatomic, copy) NSSet<NSString *> *members;
@property(nonatomic) BOOL discovering;
@property(nonatomic) BOOL switching;
@end

@implementation CastOutput
- (void)discover:(BOOL)enabled {
    if (self.discovering == enabled) return;
    if (![GCKCastContext isSharedInstanceInitialized]) {
        if (!enabled) return;
        GCKDiscoveryCriteria *criteria = [[GCKDiscoveryCriteria alloc] initWithApplicationID:kGCKDefaultMediaReceiverApplicationID];
        GCKCastOptions *options = [[GCKCastOptions alloc] initWithDiscoveryCriteria:criteria];
        options.disableDiscoveryAutostart = YES;
        options.startDiscoveryAfterFirstTapOnCastButton = NO;
        options.suspendSessionsWhenBackgrounded = NO;
        [GCKCastContext setSharedInstanceWithOptions:options];
    }
    GCKCastContext *context = [GCKCastContext sharedInstance];
    self.discovering = enabled;
    if (enabled) {
        [context.sessionManager removeListener:self];
        [context.sessionManager addListener:self];
        [context.discoveryManager startDiscovery];
    } else {
        [context.discoveryManager stopDiscovery];
    }
}

- (GCKDevice *)device:(NSString *)identifier {
    if (![GCKCastContext isSharedInstanceInitialized]) return nil;
    GCKDiscoveryManager *manager = [GCKCastContext sharedInstance].discoveryManager;
    for (NSUInteger i = 0; i < manager.deviceCount; ++i) {
        GCKDevice *device = [manager deviceAtIndex:i];
        if ([identifier isEqualToString:[@"cast:" stringByAppendingString:device.deviceID]]) return device;
    }
    return nil;
}

- (NSArray<NSDictionary<NSString *, NSString *> *> *)devices {
    if (![GCKCastContext isSharedInstanceInitialized]) return @[];
    GCKDiscoveryManager *manager = [GCKCastContext sharedInstance].discoveryManager;
    NSMutableArray *devices = [NSMutableArray array];
    for (NSUInteger i = 0; i < MIN(128U, manager.deviceCount); ++i) {
        GCKDevice *device = [manager deviceAtIndex:i];
        if (!device.deviceID.length || !device.ipAddress.length) continue;
        [devices addObject:@{@"id": [@"cast:" stringByAppendingString:device.deviceID],
            @"name": device.friendlyName ?: device.deviceID, @"address": device.ipAddress}];
    }
    return devices;
}

- (BOOL)allowsPeer:(NSString *)peer forGroup:(NSString *)identifier {
    if (![identifier isEqual:self.identifier]) return NO;
    for (NSString *member in self.members) {
        GCKDevice *device = [self device:[@"cast:" stringByAppendingString:member]];
        if ([peer isEqual:device.ipAddress]) return YES;
    }
    return NO;
}

- (void)castSession:(GCKCastSession *)session didReceiveMultizoneStatus:(GCKMultizoneStatus *)status {
    if (![self.identifier isEqual:[@"cast:" stringByAppendingString:session.device.deviceID]]) return;
    NSMutableSet *ids = [NSMutableSet set];
    for (GCKMultizoneDevice *member in status.devices) if (member.deviceID.length) [ids addObject:member.deviceID];
    self.members = ids;
}

- (void)finish:(BOOL)ok {
    void (^callback)(BOOL) = self.completion;
    self.completion = nil;
    self.load.delegate = nil;
    self.load = nil;
    if (callback) callback(ok);
}

- (void)loadInto:(GCKSession *)session {
    if (!self.completion || !session.remoteMediaClient || !self.stream ||
        ![self.identifier isEqualToString:[@"cast:" stringByAppendingString:session.device.deviceID]]) return;
    if (session.device.type == GCKDeviceTypeSpeakerGroup && [session isKindOfClass:GCKCastSession.class]) {
        GCKCastSession *group = (GCKCastSession *)session;
        [group addDeviceStatusListener:self];
        [group requestMultizoneStatus];
    }
    GCKMediaInformationBuilder *media = [[GCKMediaInformationBuilder alloc] initWithContentURL:self.stream];
    media.contentType = @"audio/wav";
    media.streamType = GCKMediaStreamTypeLive;
    GCKMediaLoadRequestDataBuilder *load = [[GCKMediaLoadRequestDataBuilder alloc] init];
    load.mediaInformation = [media build];
    self.load = [session.remoteMediaClient loadMediaWithLoadRequestData:[load build]];
    self.load.delegate = self;
}

- (void)play:(NSString *)identifier url:(NSURL *)url completion:(void (^)(BOOL))completion {
    GCKDevice *device = [self device:identifier];
    if (!device) { completion(NO); return; }
    [self finish:NO];
    self.identifier = identifier;
    self.stream = url;
    self.completion = completion;
    GCKSessionManager *manager = [GCKCastContext sharedInstance].sessionManager;
    if ([manager.currentCastSession.device.deviceID isEqual:device.deviceID] && [manager hasConnectedCastSession]) {
        [self loadInto:manager.currentCastSession];
    } else if (manager.currentSession && ![manager.currentSession.device.deviceID isEqual:device.deviceID]) {
        self.switching = YES;
        [manager endSessionAndStopCasting:NO];
    } else if (![manager startSessionWithDevice:device]) {
        [self finish:NO];
    }
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 20 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
        if (self.stream == url && self.completion) [self finish:NO];
    });
}

- (void)pollPosition:(NSString *)identifier completion:(void (^)(double))completion {
    if (![identifier isEqual:self.identifier] || !self.stream) return;
    GCKRemoteMediaClient *client = [GCKCastContext sharedInstance].sessionManager.currentCastSession.remoteMediaClient;
    NSTimeInterval now = NSProcessInfo.processInfo.systemUptime;
    if (!client || (self.poll && now - self.pollTime < 1.0)) return;
    self.poll.delegate = nil;
    self.pollTime = now;
    self.positionReply = completion;
    self.poll = [client requestStatus];
    self.poll.delegate = self;
}

- (void)stop:(NSString *)identifier {
    if (![identifier isEqual:self.identifier]) return;
    [self finish:NO];
    self.stream = nil;
    self.poll.delegate = nil;
    self.poll = nil;
    self.positionReply = nil;
    self.members = nil;
    self.switching = NO;
    self.identifier = nil;
    [[GCKCastContext sharedInstance].sessionManager endSessionAndStopCasting:NO];
}

- (void)sessionManager:(GCKSessionManager *)manager didStartSession:(GCKSession *)session { [self loadInto:session]; }
- (void)sessionManager:(GCKSessionManager *)manager didEndSession:(GCKSession *)session withError:(NSError *)error {
    if (!self.switching || !self.completion) return;
    self.switching = NO;
    GCKDevice *device = [self device:self.identifier];
    if (!device || ![manager startSessionWithDevice:device]) [self finish:NO];
}
- (void)sessionManager:(GCKSessionManager *)manager didFailToStartSession:(GCKSession *)session withError:(NSError *)error {
    if ([self.identifier isEqual:[@"cast:" stringByAppendingString:session.device.deviceID]]) [self finish:NO];
}
- (void)requestDidComplete:(GCKRequest *)request {
    if (request == self.load) [self finish:YES];
    if (request != self.poll) return;
    void (^reply)(double) = self.positionReply;
    self.poll = nil;
    self.positionReply = nil;
    GCKMediaStatus *status = [GCKCastContext sharedInstance].sessionManager.currentCastSession.remoteMediaClient.mediaStatus;
    if (reply && NSProcessInfo.processInfo.systemUptime - self.pollTime <= 0.25 &&
        status.playerState == GCKMediaPlayerStatePlaying && [status.mediaInformation.contentURL isEqual:self.stream]) {
        reply(status.streamPosition);
    }
}
- (void)request:(GCKRequest *)request didFailWithError:(GCKError *)error {
    if (request == self.load) [self finish:NO];
    if (request == self.poll) { self.poll = nil; self.positionReply = nil; }
}
@end
