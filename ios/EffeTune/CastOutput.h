#import <Foundation/Foundation.h>

NS_ASSUME_NONNULL_BEGIN
@interface CastOutput : NSObject
- (void)discover:(BOOL)enabled;
- (NSArray<NSDictionary<NSString *, NSString *> *> *)devices;
- (BOOL)allowsPeer:(NSString *)peer forGroup:(NSString *)identifier NS_SWIFT_NAME(allowsPeer(_:forGroup:));
- (void)play:(NSString *)identifier url:(NSURL *)url completion:(void (^)(BOOL))completion
    NS_SWIFT_NAME(play(_:url:completion:));
- (void)pollPosition:(NSString *)identifier completion:(void (^)(double))completion NS_SWIFT_NAME(pollPosition(_:completion:));
- (void)stop:(NSString *)identifier;
@end
NS_ASSUME_NONNULL_END
