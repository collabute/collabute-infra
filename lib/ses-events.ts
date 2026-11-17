import { Duration } from "aws-cdk-lib"
import * as ses from "aws-cdk-lib/aws-ses"
import * as sns from "aws-cdk-lib/aws-sns"
import * as subscriptions from "aws-cdk-lib/aws-sns-subscriptions"
import { Construct } from "constructs"
import { publicHostname, sesConfigurationSetName, sesEventsTopicName, type EnvName } from "./config.ts"

/** Gateway route that verifies the SNS signature and stores each SES event. */
export const SES_EVENTS_WEBHOOK_PATH = "/api/webhooks/ses"

/**
 * SES configuration set for one env. The gateway sends every email with it
 * (SES_CONFIGURATION_SET), which turns on open and click tracking and
 * publishes every sending event to an SNS topic. The topic delivers to the
 * gateway's webhook over HTTPS; the gateway only accepts messages SNS signed
 * for this topic (SES_EVENTS_TOPIC_ARN) and confirms the subscription itself.
 */
export class SesEvents extends Construct {
  constructor(scope: Construct, id: string, env: EnvName) {
    super(scope, id)

    const topic = new sns.Topic(this, "Topic", {
      topicName: sesEventsTopicName(env),
      displayName: `Collabute ${env} SES events`,
      signatureVersion: "2",
    })

    const configurationSet = new ses.ConfigurationSet(this, "ConfigurationSet", {
      configurationSetName: sesConfigurationSetName(env),
      reputationMetrics: true,
    })
    configurationSet.addEventDestination("Sns", {
      configurationSetEventDestinationName: "gateway-webhook",
      destination: ses.EventDestination.snsTopic(topic),
      events: [
        ses.EmailSendingEvent.SEND,
        ses.EmailSendingEvent.DELIVERY,
        ses.EmailSendingEvent.DELIVERY_DELAY,
        ses.EmailSendingEvent.BOUNCE,
        ses.EmailSendingEvent.COMPLAINT,
        ses.EmailSendingEvent.REJECT,
        ses.EmailSendingEvent.OPEN,
        ses.EmailSendingEvent.CLICK,
        ses.EmailSendingEvent.RENDERING_FAILURE,
      ],
    })

    topic.addSubscription(
      new subscriptions.UrlSubscription(`https://${publicHostname(env, "api")}${SES_EVENTS_WEBHOOK_PATH}`, {
        protocol: sns.SubscriptionProtocol.HTTPS,
        // Ride out a gateway deploy or outage (about 30 minutes of retries).
        deliveryPolicy: {
          healthyRetryPolicy: {
            numRetries: 15,
            numMinDelayRetries: 2,
            numMaxDelayRetries: 5,
            minDelayTarget: Duration.seconds(10),
            maxDelayTarget: Duration.seconds(300),
            backoffFunction: sns.BackoffFunction.EXPONENTIAL,
          },
          throttlePolicy: { maxReceivesPerSecond: 20 },
        },
      }),
    )
  }
}
