
import asyncio
from collections.abc import AsyncIterator
from datetime import datetime
from typing import Annotated, Literal

from fastapi import (
    APIRouter,
    HTTPException,
    Path,
)
from fastapi.responses import StreamingResponse
from pydantic import TypeAdapter
from tortoise.functions import Max

from app.constants import JST
from app.models.comment import (
    Comment,
    CommentResponse,
    Thread,
    ThreadWithCommentsResponse,
)


# チャンクごとに検証・シリアライズ用のスキーマを構築すると負荷が増えるため、全リクエストで共有する
COMMENT_RESPONSES_ADAPTER = TypeAdapter(list[CommentResponse])

# ルーター
router = APIRouter(
    tags = ['Threads'],
    prefix = '/api/v1',
)


@router.get(
    '/threads/{thread_id}',
    summary = 'スレッド取得 API',
    response_description = 'スレッド情報とスレッド内の全コメント。',
    response_model = ThreadWithCommentsResponse,
)
async def ThreadAPI(thread_id: Annotated[int, Path(description='スレッド ID 。')]) -> StreamingResponse:
    """
    指定されたスレッドの情報と、スレッド内の全コメントを取得する。
    \f
    Args:
        thread_id (int): スレッド ID

    Returns:
        StreamingResponse: スレッド情報と全コメントを含む JSON レスポンス
    """

    async def GenerateBody() -> AsyncIterator[bytes]:
        """
        スレッド情報に続けてコメントを分割して送信する。

        Yields:
            bytes: スレッド取得 API のレスポンスを構成する JSON の一部
        """

        # comments は最後のフィールドなので、空配列とオブジェクトを閉じる末尾の ]} だけを後で送る
        yield thread_response.model_dump_json().encode('utf-8')[:-2]

        # idx_thread_id_id を使い、前のチャンクの末尾から ID 順に取得する
        ## 送信待ちの間も DB 接続を占有してしまうため、取得全体をトランザクションで囲まずに毎回接続を返す
        last_id = 0
        while max_id is not None and last_id < max_id:
            # 切断通知がミドルウェアを経由して届くため、次の SQL を発行する前に切断監視タスクへ処理を譲る
            await asyncio.sleep(0)
            rows = await Comment.filter(
                thread_id = thread_id,
                id__gt = last_id,
                id__lte = max_id,
            ).order_by('id').limit(1000).values(
                'id', 'thread_id', 'no', 'vpos', 'date', 'mail', 'user_id', 'premium', 'anonymity', 'content',
            )
            if not rows:
                break

            # DB からの取得中に切断された場合も、JSON 化の前にキャンセルを受け付ける
            await asyncio.sleep(0)
            # StreamingResponse では FastAPI によるレスポンスの検証を経由しないため、チャンクごとに検証する
            comments = COMMENT_RESPONSES_ADAPTER.validate_python(rows)
            # 各配列の外側の括弧を取り除き、チャンク間をカンマでつないで1つの配列として返す
            separator = b',' if last_id > 0 else b''
            yield separator + COMMENT_RESPONSES_ADAPTER.dump_json(comments)[1:-1]
            last_id = comments[-1].id

        yield b']}'

    # スレッドが存在するか確認
    thread = await Thread.filter(id=thread_id).first()
    if not thread:
        raise HTTPException(status_code=404, detail='Thread not found.')

    # スレッドの現在のステータスを算出する
    now = datetime.now(JST)
    status: Literal['ACTIVE', 'UPCOMING', 'PAST']
    if thread.start_at <= now <= thread.end_at:
        status = 'ACTIVE'
    elif thread.start_at > now:
        status = 'UPCOMING'
    else:
        status = 'PAST'

    # 取得中の新規投稿を含めないよう、レスポンス開始前に末尾の ID を確定する
    [summary] = await Comment.filter(thread_id=thread.id).annotate(max_id=Max('id')).values('max_id')
    max_id: int | None = summary['max_id']

    # スレッド情報を先に検証し、コメントは送信時に取得する
    thread_response = ThreadWithCommentsResponse(
        id = thread.id,
        channel_id = f'jk{thread.channel_id}',
        start_at = thread.start_at,
        end_at = thread.end_at,
        duration = thread.duration,
        title = thread.title,
        description = thread.description,
        status = status,
        comments = [],
    )

    return StreamingResponse(GenerateBody(), media_type='application/json')
