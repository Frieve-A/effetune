#import <Foundation/Foundation.h>

NS_ASSUME_NONNULL_BEGIN
@interface OpenHomeRuntime : NSObject
- (instancetype)initWithOutput:(void (^)(NSString *))output ended:(void (^)(void))ended;
- (BOOL)writeLine:(NSString *)line;
- (void)stop;
@end
NS_ASSUME_NONNULL_END
