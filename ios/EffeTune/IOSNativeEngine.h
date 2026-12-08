#import <Foundation/Foundation.h>
NS_ASSUME_NONNULL_BEGIN
@interface IOSNativeEngine : NSObject
- (instancetype)initPhysical:(BOOL)physical
                      output:(void (^)(NSString *kind, NSDictionary *message,
                                       NSString *_Nullable attachment))output
                       ended:(void (^)(BOOL failed))ended;
- (BOOL)sendKind:(NSString *)kind message:(NSDictionary *)message attachment:(NSData *)attachment;
- (void)stop;
- (void)waitUntilStopped;
@end
NS_ASSUME_NONNULL_END
