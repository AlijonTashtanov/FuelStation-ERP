import { Module } from '@nestjs/common';
import { AgentBridgeService } from './agent-bridge.service';
import { AgentGateway } from './agent.gateway';

/** Cloud-side bridge to station agents (remote serial transport). */
@Module({
  imports: [],
  providers: [AgentBridgeService, AgentGateway],
  exports: [AgentBridgeService],
})
export class AgentBridgeModule {}
