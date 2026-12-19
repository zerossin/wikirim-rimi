import type { CompanionBridge } from '../electron/index.js';
import type { AppDefinition, ScreenContext } from '../contracts/app.js';

export type AppPresentation<Screen = unknown> = Pick<AppDefinition<Screen>, 'id' | 'name' | 'modes' | 'screens'>;

/** 제공자나 비밀을 가진 서비스를 받지 않는다. */
export interface CompanionViewProps<Screen = unknown> {
  readonly app: AppPresentation<Screen>;
  readonly bridge: CompanionBridge;
  readonly context: ScreenContext;
  /** 앱이 알고 있는 응답 진행 상태. 중단 버튼은 전송 완료 뒤에도 유지할 수 있다. */
  readonly responding?: boolean;
}
