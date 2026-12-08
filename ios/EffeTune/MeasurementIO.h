#import <Foundation/Foundation.h>

NS_ASSUME_NONNULL_BEGIN
@interface MeasurementIO : NSObject
- (BOOL)openAtRate:(unsigned)rate deviceRate:(unsigned)deviceRate
     inputChannels:(unsigned)inputs selected:(NSArray<NSNumber *> *)selected
    outputChannels:(unsigned)outputs deviceOutputs:(unsigned)deviceOutputs
    NS_SWIFT_NAME(open(rate:deviceRate:inputs:selected:outputs:deviceOutputs:));
- (nullable NSDictionary *)perform:(NSString *)command payload:(NSDictionary *)payload;
- (void)stop;
@end
NS_ASSUME_NONNULL_END
